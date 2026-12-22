// ============================================================
// Sonora - Login de usuarios (Firebase Auth) + planos free/premium
//
// Fluxo:
//   1. O app faz login no Firebase (Google, Microsoft ou e-mail/senha) e
//      recebe um ID token (vale 1h).
//   2. O app troca esse token por uma SESSAO do Sonora em POST /auth/sessao
//      (vale 30 dias). A sessao vai na URL do audio como ?s=... -- precisa
//      ser longa porque o just_audio monta a fila inteira de uma vez e as
//      ultimas faixas tocam horas depois.
//   3. exigirSessao (usado no lugar de exigirAppIdLiberado) confere a
//      assinatura da sessao e o cadastro do usuario no Firestore
//      (usuarios/{uid}: status ativo/bloqueado, plano free/premium).
//
// Bloquear um usuario = status 'bloqueado' no Firestore; vale em ate 30s
// (cache em memoria), mesmo com a sessao ainda dentro do prazo.
//
// Variaveis de ambiente:
//   EXIGIR_LOGIN=1     liga a exigencia de login em /cache, /midia, /capa
//                      e /api/playlists. Sem isso tudo segue como antes
//                      (so ?appId=) -- e a chave de ligar/desligar.
//   SESSAO_SEGREDO     texto longo e aleatorio (>=32 caracteres) usado pra
//                      assinar as sessoes. Trocar invalida todas.
//   FIREBASE_PROJECT_ID  id do projeto do Firebase do login (padrao: sonora2).
//   COTA_OUVIR_FREE / COTA_OUVIR_PREMIUM / COTA_BAIXAR_PREMIUM
//                      limite DIARIO de faixas DIFERENTES por conta em /midia
//                      (padrao 300 / 600 / 500). 0 = sem limite. O dia conta
//                      pelo horario de Brasilia; passou do limite = HTTP 429.
// ============================================================

const crypto = require('crypto');

const SESSAO_VALIDADE_MS = 30 * 24 * 60 * 60 * 1000;
const USUARIO_CACHE_TTL_MS = 30 * 1000;

const EXIGIR_LOGIN = process.env.EXIGIR_LOGIN === '1';
const SESSAO_SEGREDO = process.env.SESSAO_SEGREDO || '';

function numeroEnv(nome, padrao) {
  const v = Number(process.env[nome]);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : padrao;
}
const COTA_OUVIR_FREE = numeroEnv('COTA_OUVIR_FREE', 300);
const COTA_OUVIR_PREMIUM = numeroEnv('COTA_OUVIR_PREMIUM', 600);
const COTA_BAIXAR_PREMIUM = numeroEnv('COTA_BAIXAR_PREMIUM', 500);
const COTA_SALVAR_A_CADA_MS = 10 * 60 * 1000;

/** Dia (AAAA-MM-DD) no horario de Brasilia (UTC-3, sem horario de verao). */
function diaBrasilia(agora = Date.now()) {
  return new Date(agora - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
// O login fica num projeto Firebase SEPARADO do projeto do Cloud Run (sonora2), entao nao ha fallback.
const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'sonora2';

// ---------------------------------------------------------------- sessao

function b64u(buf) {
  return Buffer.from(buf).toString('base64url');
}

function assinar(texto) {
  return crypto.createHmac('sha256', SESSAO_SEGREDO).update(texto).digest('base64url');
}

/** Cria o texto "uid.expiraEmMs.assinatura". */
function criarSessao(uid, agora = Date.now()) {
  if (SESSAO_SEGREDO.length < 32) throw new Error('SESSAO_SEGREDO ausente ou curto demais (minimo 32).');
  const corpo = `${b64u(uid)}.${agora + SESSAO_VALIDADE_MS}`;
  return `${corpo}.${assinar(corpo)}`;
}

/** Devolve { uid, expiraEm } se a sessao e valida e nao expirou; senao null. */
function lerSessao(texto, agora = Date.now()) {
  if (typeof texto !== 'string' || SESSAO_SEGREDO.length < 32) return null;
  const partes = texto.split('.');
  if (partes.length !== 3) return null;
  const [uidB64, expiraStr, assinatura] = partes;
  const esperada = assinar(`${uidB64}.${expiraStr}`);
  const a = Buffer.from(assinatura);
  const b = Buffer.from(esperada);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const expiraEm = Number(expiraStr);
  if (!Number.isFinite(expiraEm) || expiraEm < agora) return null;
  let uid;
  try {
    uid = Buffer.from(uidB64, 'base64url').toString('utf8');
  } catch (_) {
    return null;
  }
  return uid ? { uid, expiraEm } : null;
}

// --------------------------------------------------------------- usuarios

function premiumAtivo(u) {
  if (!u || u.plano !== 'premium') return false;
  if (!u.premiumAte) return true; // premium sem data = por tempo indeterminado
  const ate = typeof u.premiumAte.toMillis === 'function' ? u.premiumAte.toMillis() : Date.parse(u.premiumAte);
  return Number.isFinite(ate) && ate > Date.now();
}

function planoEfetivo(u) {
  return premiumAtivo(u) ? 'premium' : 'free';
}

/**
 * Registra as rotas e devolve { exigirSessao }.
 * deps: { app, getFirestore, Firestore, chavePainelValida, limitar }
 *   limitar: middleware de rate limit pras rotas /auth (ex.: limiteValidar).
 *   resolverFaixas: (opcional) async (ids) => Map(id -> { nome, artista }) pro painel de engajamento.
 */
function montarAuth({ app, getFirestore, Firestore, chavePainelValida, limitar, resolverFaixas }) {
  let adminAuth = null;
  function getAdminAuth() {
    if (!adminAuth) {
      const admin = require('firebase-admin');
      if (!admin.apps.length) admin.initializeApp(FIREBASE_PROJECT_ID ? { projectId: FIREBASE_PROJECT_ID } : undefined);
      adminAuth = admin.auth();
    }
    return adminAuth;
  }

  // CORS pras rotas /auth (o app web/PWA chama de outro endereco)
  app.use('/auth', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  const cacheUsuarios = new Map(); // uid -> { dados, expiraEm }

  async function carregarUsuario(uid) {
    const agora = Date.now();
    const c = cacheUsuarios.get(uid);
    if (c && c.expiraEm > agora) return c.dados;
    const snap = await getFirestore().collection('usuarios').doc(uid).get();
    const dados = snap.exists ? snap.data() : null;
    cacheUsuarios.set(uid, { dados, expiraEm: agora + USUARIO_CACHE_TTL_MS });
    if (cacheUsuarios.size > 5000) cacheUsuarios.clear();
    return dados;
  }

  function esquecerUsuario(uid) {
    cacheUsuarios.delete(uid);
  }

  function resumo(uid, u) {
    return {
      uid,
      email: u.email || '',
      nome: u.nome || '',
      plano: planoEfetivo(u),
      status: u.status || 'ativo',
    };
  }

  // ---- cota diaria de faixas por conta -------------------------------
  // Conta faixas DIFERENTES (repetir ou pular dentro da mesma faixa nao gasta
  // cota). Fica em memoria e e salva no Firestore em lote (uso_diario/{dia}_{uid})
  // a cada 10 min -- uma escrita por conta ativa, pra nao estourar a cota gratis.
  const usoDia = new Map(); // uid -> { dia, ouvir:Set, baixar:Set, baseOuvir, baseBaixar, atingiu, sujo, email, pronto }

  function limiteDaCota(plano, download) {
    if (download) return COTA_BAIXAR_PREMIUM;
    return plano === 'premium' ? COTA_OUVIR_PREMIUM : COTA_OUVIR_FREE;
  }

  function entradaDeUso(uid, email) {
    const dia = diaBrasilia();
    let e = usoDia.get(uid);
    if (e && e.dia === dia) {
      if (email) e.email = email;
      return e;
    }
    e = { dia, ouvir: new Set(), baixar: new Set(), baseOuvir: 0, baseBaixar: 0, atingiu: false, sujo: false, email: email || '' };
    usoDia.set(uid, e);
    // Se o servidor reiniciou no meio do dia, retoma a contagem ja salva.
    e.pronto = (async () => {
      try {
        const snap = await getFirestore().collection('uso_diario').doc(`${dia}_${uid}`).get();
        if (snap.exists) {
          const d = snap.data();
          e.baseOuvir = Number(d.ouvir) || 0;
          e.baseBaixar = Number(d.baixar) || 0;
          e.atingiu = d.atingiu === true;
        }
      } catch (err) {
        console.error('Aviso: nao consegui ler o uso diario de', uid, err && err.message);
      }
    })();
    return e;
  }

  /** { ok:true } ou { ok:false, tipo, limite }. Nunca lanca. */
  async function registrarUso(uid, plano, email, fileId, download) {
    try {
      const e = entradaDeUso(uid, email);
      await e.pronto;
      const conj = download ? e.baixar : e.ouvir;
      if (conj.has(fileId)) return { ok: true };
      const limite = limiteDaCota(plano, download);
      const usado = (download ? e.baseBaixar : e.baseOuvir) + conj.size;
      if (limite > 0 && usado >= limite) {
        if (!e.atingiu) console.log('AUDITORIA cota-atingida', uid, download ? 'baixar' : 'ouvir', limite);
        e.atingiu = true;
        e.sujo = true;
        return { ok: false, tipo: download ? 'baixar' : 'ouvir', limite };
      }
      conj.add(fileId);
      e.sujo = true;
      if (!download) anotarPlay(uid, email, e.dia, fileId);
      return { ok: true };
    } catch (err) {
      console.error('Erro na cota diaria (liberando):', err);
      return { ok: true }; // falha na cota nunca derruba a musica
    }
  }

  // ---- historico de plays por conta (painel de engajamento) ------------
  // Cada faixa NOVA tocada no dia (a mesma que conta na cota) vira um evento {f, t}.
  // Fica em memoria e e gravado em lote em plays_dia/{dia}_{uid} (um documento por conta
  // por dia, com array de eventos) -- poucas escritas no Firestore, sem indice composto.
  const playsPend = new Map(); // chave -> { uid, email, dia, itens: [{ f, t }] }
  const PLAYS_SALVAR_A_CADA_MS = 2 * 60 * 1000;

  function anotarPlay(uid, email, dia, fileId) {
    try {
      const chave = `${dia}_${uid}`;
      let p = playsPend.get(chave);
      if (!p) { p = { uid, email: email || '', dia, itens: [] }; playsPend.set(chave, p); }
      if (email) p.email = email;
      p.itens.push({ f: String(fileId), t: Date.now() });
    } catch (err) {
      console.error('Aviso: falha ao anotar play:', err && err.message);
    }
  }

  async function salvarPlaysPendentes() {
    for (const [chave, p] of Array.from(playsPend)) {
      const n = p.itens.length;
      if (!n) { playsPend.delete(chave); continue; }
      try {
        await getFirestore().collection('plays_dia').doc(chave).set({
          uid: p.uid, email: p.email, dia: p.dia,
          itens: Firestore.FieldValue.arrayUnion(...p.itens.slice(0, n)),
          atualizadoEm: Firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        p.itens.splice(0, n);
        if (!p.itens.length && p.dia !== diaBrasilia()) playsPend.delete(chave);
      } catch (err) {
        console.error('Aviso: nao consegui salvar os plays de', p.uid, err && err.message);
      }
    }
  }
  const timerPlays = setInterval(() => { salvarPlaysPendentes().catch(() => {}); }, PLAYS_SALVAR_A_CADA_MS);
  if (timerPlays.unref) timerPlays.unref();

  /** Eventos dos ultimos `dias` dias (gravados + ainda em memoria). [{ uid, email, dia, f, t }] */
  async function lerPlays(dias, uidFiltro) {
    const inicio = diaBrasilia(Date.now() - (dias - 1) * 86400000);
    let q = getFirestore().collection('plays_dia');
    q = uidFiltro ? q.where('uid', '==', uidFiltro) : q.where('dia', '>=', inicio);
    const snap = await q.limit(20000).get();
    const out = [];
    snap.docs.forEach((d) => {
      const x = d.data();
      if (x.dia < inicio) return;
      (x.itens || []).forEach((it) => out.push({ uid: x.uid, email: x.email || '', dia: x.dia, f: it.f, t: it.t }));
    });
    for (const p of playsPend.values()) {
      if (p.dia < inicio || (uidFiltro && p.uid !== uidFiltro)) continue;
      p.itens.forEach((it) => out.push({ uid: p.uid, email: p.email, dia: p.dia, f: it.f, t: it.t }));
    }
    return out;
  }

  function usoAtual(e) {
    return { ouvir: e.baseOuvir + e.ouvir.size, baixar: e.baseBaixar + e.baixar.size, atingiu: e.atingiu };
  }

  async function salvarUsoPendente() {
    const hoje = diaBrasilia();
    for (const [uid, e] of usoDia) {
      if (e.sujo) {
        try {
          const u = usoAtual(e);
          await getFirestore().collection('uso_diario').doc(`${e.dia}_${uid}`).set({
            uid, email: e.email, dia: e.dia, ouvir: u.ouvir, baixar: u.baixar, atingiu: u.atingiu,
            atualizadoEm: Firestore.FieldValue.serverTimestamp(),
          });
          e.sujo = false;
        } catch (err) {
          console.error('Aviso: nao consegui salvar o uso diario de', uid, err && err.message);
        }
      }
      if (e.dia !== hoje && !e.sujo) usoDia.delete(uid);
    }
    if (usoDia.size > 20000) usoDia.clear();
  }
  const timerCota = setInterval(() => { salvarUsoPendente().catch(() => {}); }, COTA_SALVAR_A_CADA_MS);
  if (timerCota.unref) timerCota.unref();

  // POST /auth/sessao  { idToken }  ->  { ok, sessao, expiraEm, usuario }
  // Cria o cadastro no primeiro login (plano free, status ativo).
  app.post('/auth/sessao', limitar, async (req, res) => {
    const idToken = req.body && req.body.idToken;
    if (typeof idToken !== 'string' || idToken.length < 20 || idToken.length > 4000) {
      return res.status(400).json({ ok: false, erro: 'idToken ausente.' });
    }
    let decodificado;
    try {
      decodificado = await getAdminAuth().verifyIdToken(idToken);
    } catch (e) {
      return res.status(401).json({ ok: false, erro: 'Login invalido ou expirado.' });
    }
    // Conta de e-mail/senha precisa ter o e-mail confirmado (Google e Microsoft ja vem confirmados).
    const provedor = (decodificado.firebase && decodificado.firebase.sign_in_provider) || '';
    if (provedor === 'password' && decodificado.email_verified !== true) {
      return res.status(403).json({ ok: false, erro: 'email_nao_confirmado' });
    }
    const uid = decodificado.uid;
    try {
      const ref = getFirestore().collection('usuarios').doc(uid);
      const snap = await ref.get();
      let u;
      if (!snap.exists) {
        u = {
          email: decodificado.email || '',
          nome: decodificado.name || '',
          provedor,
          plano: 'free',
          status: 'ativo',
          criadoEm: Firestore.FieldValue.serverTimestamp(),
          ultimoAcesso: Firestore.FieldValue.serverTimestamp(),
        };
        await ref.set(u);
        u = { ...u, criadoEm: new Date(), ultimoAcesso: new Date() };
      } else {
        u = snap.data();
        // atualiza o ultimo acesso sem esperar (nao bloqueia o login)
        ref.update({ ultimoAcesso: Firestore.FieldValue.serverTimestamp() }).catch(() => {});
      }
      esquecerUsuario(uid);
      if (u.status === 'bloqueado') {
        return res.status(403).json({ ok: false, erro: 'conta_bloqueada' });
      }
      const sessao = criarSessao(uid);
      return res.json({ ok: true, sessao, expiraEm: Date.now() + SESSAO_VALIDADE_MS, usuario: resumo(uid, u) });
    } catch (e) {
      console.error('Erro em /auth/sessao:', e);
      return res.status(500).json({ ok: false, erro: 'Falha ao criar a sessao.' });
    }
  });

  /**
   * Middleware: exige sessao valida (?s=... ou header "Authorization: Bearer ...")
   * e usuario ativo. Em pedidos de download offline (?dl=1) exige premium.
   * Coloca o usuario em req.usuario.
   */
  async function exigirSessao(req, res, next) {
    const auth = req.get('Authorization') || '';
    const texto = req.query.s || (auth.startsWith('Bearer ') ? auth.slice(7) : '');
    const sessao = lerSessao(String(texto));
    if (!sessao) {
      return res.status(401).json({ erro: 'login_necessario' });
    }
    try {
      const u = await carregarUsuario(sessao.uid);
      if (!u || u.status === 'bloqueado') {
        return res.status(403).json({ erro: 'conta_bloqueada' });
      }
      if (req.query.dl === '1' && !premiumAtivo(u)) {
        return res.status(403).json({ erro: 'premium_necessario' });
      }
      req.usuario = { uid: sessao.uid, plano: planoEfetivo(u), email: u.email || '' };
      // Cota diaria: so na entrega de audio (/midia/:fileId), por faixa diferente.
      if (req.path.startsWith('/midia/') && req.params && req.params.fileId) {
        const r = await registrarUso(sessao.uid, req.usuario.plano, req.usuario.email, req.params.fileId, req.query.dl === '1');
        if (!r.ok) {
          return res.status(429).json({ erro: 'limite_diario', tipo: r.tipo, limite: r.limite });
        }
      }
      return next();
    } catch (e) {
      console.error('Erro ao checar a sessao:', e);
      return res.status(503).json({ erro: 'Falha ao checar o login. Tente novamente.' });
    }
  }

  // GET /auth/eu?s=...  ->  plano atual (o app usa pra mostrar/esconder recursos premium)
  app.get('/auth/eu', limitar, async (req, res) => {
    const sessao = lerSessao(String(req.query.s || ''));
    if (!sessao) return res.status(401).json({ ok: false, erro: 'login_necessario' });
    try {
      const u = await carregarUsuario(sessao.uid);
      if (!u || u.status === 'bloqueado') return res.status(403).json({ ok: false, erro: 'conta_bloqueada' });
      return res.json({ ok: true, usuario: resumo(sessao.uid, u) });
    } catch (e) {
      return res.status(503).json({ ok: false, erro: 'Falha ao consultar.' });
    }
  });

  // ---- administracao (PAINEL_CHAVE) ----

  // GET /api/admin/usuarios-login -> lista de contas cadastradas
  app.get('/api/admin/usuarios-login', limitar, async (req, res) => {
    if (!chavePainelValida(req)) return res.status(403).json({ erro: 'Chave ausente ou incorreta.' });
    try {
      const snap = await getFirestore().collection('usuarios').orderBy('criadoEm', 'desc').limit(1000).get();
      const hoje = diaBrasilia();
      const usoSalvo = new Map();
      try {
        const q = await getFirestore().collection('uso_diario').where('dia', '==', hoje).limit(2000).get();
        q.docs.forEach((x) => usoSalvo.set(x.data().uid, x.data()));
      } catch (err) {
        console.error('Aviso: nao consegui ler uso_diario para o painel:', err && err.message);
      }
      const lista = snap.docs.map((d) => {
        const u = d.data();
        const mem = usoDia.get(d.id);
        const uso = mem && mem.dia === hoje ? usoAtual(mem) : (usoSalvo.get(d.id) || {});
        const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : null);
        return {
          uid: d.id,
          email: u.email || '',
          nome: u.nome || '',
          provedor: u.provedor || '',
          plano: planoEfetivo(u),
          planoGravado: u.plano || 'free',
          premiumAte: ms(u.premiumAte) || (typeof u.premiumAte === 'string' ? Date.parse(u.premiumAte) : null),
          status: u.status || 'ativo',
          criadoEm: ms(u.criadoEm),
          ultimoAcesso: ms(u.ultimoAcesso),
          usoOuvirHoje: Number(uso.ouvir) || 0,
          usoBaixarHoje: Number(uso.baixar) || 0,
          atingiuLimiteHoje: uso.atingiu === true,
        };
      });
      return res.json({ ok: true, total: lista.length, usuarios: lista });
    } catch (e) {
      console.error('Erro em /api/admin/usuarios-login:', e);
      return res.status(500).json({ erro: 'Falha ao listar.' });
    }
  });

  // GET /api/admin/engajamento-contas?dias=14 -> engajamento agregado por conta (painel)
  app.get('/api/admin/engajamento-contas', limitar, async (req, res) => {
    if (!chavePainelValida(req)) return res.status(403).json({ erro: 'Chave ausente ou incorreta.' });
    try {
      const dias = Math.min(60, Math.max(1, Number(req.query.dias) || 14));
      const eventos = await lerPlays(dias, null);
      const hoje = diaBrasilia();
      const sete = diaBrasilia(Date.now() - 6 * 86400000);

      const porDia = new Map(); // dia -> { total, contas:Set }
      for (let i = dias - 1; i >= 0; i--) porDia.set(diaBrasilia(Date.now() - i * 86400000), { total: 0, contas: new Set() });
      const horas = new Array(24).fill(0);
      const porFaixa = new Map();
      const porConta = new Map();
      let primeiro = null;
      const ativasHoje = new Set();
      const ativas7 = new Set();

      for (const ev of eventos) {
        const d = porDia.get(ev.dia);
        if (d) { d.total += 1; d.contas.add(ev.uid); }
        const h = new Date(ev.t - 3 * 3600000).getUTCHours();
        if (h >= 0 && h < 24) horas[h] += 1;
        porFaixa.set(ev.f, (porFaixa.get(ev.f) || 0) + 1);
        let c = porConta.get(ev.uid);
        if (!c) { c = { uid: ev.uid, email: ev.email, plays: 0, dias: new Set(), ultimo: 0 }; porConta.set(ev.uid, c); }
        c.plays += 1; c.dias.add(ev.dia); if (ev.t > c.ultimo) c.ultimo = ev.t;
        if (ev.email) c.email = ev.email;
        if (ev.dia === hoje) ativasHoje.add(ev.uid);
        if (ev.dia >= sete) ativas7.add(ev.uid);
        if (!primeiro || ev.dia < primeiro) primeiro = ev.dia;
      }

      const topIds = Array.from(porFaixa.entries()).sort((a, b) => b[1] - a[1]);
      let nomes = new Map();
      if (resolverFaixas) {
        try { nomes = await resolverFaixas(topIds.map(([id]) => id)); } catch (err) {
          console.error('Aviso: nao consegui resolver nomes de faixas:', err && err.message);
        }
      }
      const porArtista = new Map();
      for (const [id, n] of topIds) {
        const info = nomes.get(id);
        const art = info && info.artista ? info.artista : null;
        if (art) porArtista.set(art, (porArtista.get(art) || 0) + n);
      }
      const topFaixas = topIds.slice(0, 10).map(([id, n]) => {
        const info = nomes.get(id) || {};
        return { id, nome: info.nome || '(faixa fora do catálogo atual)', artista: info.artista || '', count: n };
      });
      const topArtistas = Array.from(porArtista.entries()).sort((a, b) => b[1] - a[1]).slice(0, 10)
        .map(([artista, count]) => ({ artista, count }));
      const contas = Array.from(porConta.values()).sort((a, b) => b.plays - a.plays).slice(0, 20)
        .map((c) => ({ uid: c.uid, email: c.email, plays: c.plays, diasAtivos: c.dias.size, ultimo: c.ultimo }));

      return res.json({
        ok: true,
        dias,
        desde: primeiro,
        totalPlays: eventos.length,
        ativasHoje: ativasHoje.size,
        ativas7d: ativas7.size,
        playsPorDia: Array.from(porDia.entries()).map(([dia, v]) => ({ dia, total: v.total, contas: v.contas.size })),
        horas,
        topFaixas,
        topArtistas,
        contas,
      });
    } catch (e) {
      console.error('Erro em /api/admin/engajamento-contas:', e);
      return res.status(500).json({ erro: 'Falha ao carregar o engajamento.' });
    }
  });

  // GET /api/admin/conta-plays?uid=X -> ultimas faixas tocadas por uma conta (ate 50, 30 dias)
  app.get('/api/admin/conta-plays', limitar, async (req, res) => {
    if (!chavePainelValida(req)) return res.status(403).json({ erro: 'Chave ausente ou incorreta.' });
    const uid = String(req.query.uid || '');
    if (!uid || uid.length > 200) return res.status(400).json({ erro: 'uid obrigatorio.' });
    try {
      const eventos = (await lerPlays(30, uid)).sort((a, b) => b.t - a.t).slice(0, 50);
      let nomes = new Map();
      if (resolverFaixas && eventos.length) {
        try { nomes = await resolverFaixas(eventos.map((x) => x.f)); } catch (err) { /* segue so com o id */ }
      }
      return res.json({
        ok: true,
        plays: eventos.map((x) => {
          const info = nomes.get(x.f) || {};
          return { id: x.f, nome: info.nome || '(faixa fora do catálogo atual)', artista: info.artista || '', t: x.t };
        }),
      });
    } catch (e) {
      console.error('Erro em /api/admin/conta-plays:', e);
      return res.status(500).json({ erro: 'Falha ao carregar os plays da conta.' });
    }
  });

  // POST /api/admin/usuario-login  { uid | email, plano?, premiumDias?, status? }
  //   plano: 'free' | 'premium'   premiumDias: numero (vencimento) ou omitido (sem vencimento)
  //   status: 'ativo' | 'bloqueado'
  app.post('/api/admin/usuario-login', limitar, async (req, res) => {
    if (!chavePainelValida(req)) return res.status(403).json({ erro: 'Chave ausente ou incorreta.' });
    const { uid, email, plano, premiumDias, status } = req.body || {};
    if (!uid && !email) return res.status(400).json({ erro: 'Informe uid ou email.' });
    if (plano !== undefined && !['free', 'premium'].includes(plano)) return res.status(400).json({ erro: 'plano invalido.' });
    if (status !== undefined && !['ativo', 'bloqueado'].includes(status)) return res.status(400).json({ erro: 'status invalido.' });
    try {
      const col = getFirestore().collection('usuarios');
      let ref;
      if (uid) {
        ref = col.doc(String(uid));
      } else {
        const q = await col.where('email', '==', String(email).trim().toLowerCase()).limit(2).get();
        if (q.empty) return res.status(404).json({ erro: 'Nenhuma conta com esse e-mail.' });
        if (q.size > 1) return res.status(409).json({ erro: 'Mais de uma conta com esse e-mail; use o uid.' });
        ref = q.docs[0].ref;
      }
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ erro: 'Usuario nao encontrado.' });
      const mudanca = {};
      if (plano !== undefined) {
        mudanca.plano = plano;
        if (plano === 'free') {
          mudanca.premiumAte = null;
        } else if (premiumDias !== undefined && premiumDias !== null && premiumDias !== '') {
          const dias = Number(premiumDias);
          if (!Number.isFinite(dias) || dias <= 0 || dias > 3650) return res.status(400).json({ erro: 'premiumDias invalido.' });
          mudanca.premiumAte = new Date(Date.now() + dias * 24 * 60 * 60 * 1000);
        } else {
          mudanca.premiumAte = null;
        }
      }
      if (status !== undefined) mudanca.status = status;
      if (!Object.keys(mudanca).length) return res.status(400).json({ erro: 'Nada para alterar.' });
      await ref.update(mudanca);
      esquecerUsuario(ref.id);
      console.log('AUDITORIA usuario-login', ref.id, JSON.stringify(mudanca));
      return res.json({ ok: true, uid: ref.id });
    } catch (e) {
      console.error('Erro em /api/admin/usuario-login:', e);
      return res.status(500).json({ erro: 'Falha ao alterar.' });
    }
  });

  return { exigirSessao };
}

module.exports = { montarAuth, criarSessao, lerSessao, premiumAtivo, planoEfetivo, EXIGIR_LOGIN };
