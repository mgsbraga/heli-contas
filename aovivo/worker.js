/**
 * Ao vivo — Cloudflare Worker.
 *
 * Acompanha a PS-MGJ pelo sinal ADS-B (adsb.lol e, quando ele não acha, adsb.fi; duas redes de
 * antenas voluntárias) e guarda o rastro,
 * para a aba Planejamento mostrar onde o helicóptero está e por onde já passou.
 *
 *  - A cada minuto (cron) procura a aeronave e, se houver posição nova, grava no KV RASTRO.
 *    Só grava quando há ponto novo: com a aeronave parada ou sem sinal, nada é escrito
 *    (o plano gratuito permite 1.000 gravações por dia; um dia inteiro de voo dá ~600).
 *  - GET /ao-vivo devolve a última posição e o rastro (com ?desde=<ms>, só os pontos novos),
 *    mais os pousos confirmados por fora do ADS-B (chave POUSOS, sempre inteira).
 *  - GET /ao-vivo?alvo=GLO2116 (teste): consulta na hora e não guarda nada.
 *
 * Os dados de ADS-B já são públicos (qualquer site de radar mostra o mesmo); aqui não há segredo.
 * Publicação: ver wrangler.toml.
 */

// Redes de ADS-B consultadas, em ordem: a segunda só entra quando a primeira não acha a aeronave
// (são antenas voluntárias diferentes; no Caribe uma pode ver o que a outra perde).
// adsb.fi pede no máximo 1 consulta por segundo e não tem busca por tipo de aeronave.
const REDES = [
  { nome: 'adsb.lol', base: 'https://api.adsb.lol/v2', porTipo: true, espera: 0 },
  { nome: 'adsb.fi', base: 'https://opendata.adsb.fi/api/v2', porTipo: false, espera: 1100 },
];
const PSMGJ = 'PSMGJ';
let PADRAO = PSMGJ; // env.ALVO troca o alvo acompanhado (só para teste local: wrangler dev --var ALVO:GLO2117)
// Códigos de transponder (ICAO 24 bits) que já soubermos ser da PS-MGJ, ex.: o americano de fábrica.
// e4a79c: visto na decolagem de Piney Flats em 07/12/2026 com a identificação "CFOFE" (não "PSMGJ"),
// código brasileiro, categoria helicóptero, rumo sul.
const HEX_CONHECIDOS = ['e4a79c'];
const BRASIL = [0xe40000, 0xe7ffff]; // faixa de códigos de transponder do Brasil
const MAX_PONTOS = 20000;
// Pousos e decolagens confirmados por fora do ADS-B (ex.: lidos no Flightradar24), para ligar no mapa
// os trechos em que nenhuma antena gratuita recebeu sinal. Gravado à mão no KV (chave POUSOS):
//   { fonte, atualizado, voos: [{ de, para, sai, chega, obs? }], aeroportos: { COD: { nome, lat, lon } } }
// O cron nunca mexe nele; o rastro ADS-B continua só com pontos recebidos de verdade.
const POUSOS = 'POUSOS';
const ORIGENS = ['https://notas.helieagle.com.br', 'https://portal.helieagle.com.br', 'http://127.0.0.1:8780'];

function buscasDe(alvo) {
  const t = alvo.toUpperCase().replace(/\s+/g, '');
  const b = [];
  if (/^[0-9A-F]{6}$/.test(t) && /\d/.test(t)) b.push(['hex', t.toLowerCase()]);
  if (t.includes('-')) b.push(['registration', t]);
  else {
    b.push(['callsign', t]);
    if (/^P[PRSTU][A-Z]{3}$/.test(t)) b.push(['registration', `${t.slice(0, 2)}-${t.slice(2)}`]);
    else if (/^N\d/.test(t)) b.push(['registration', t]);
  }
  return b;
}

const ultimaConsulta = {};
async function api(rede, caminho) {
  const falta = (ultimaConsulta[rede.nome] || 0) + rede.espera - Date.now();
  if (falta > 0) await new Promise((ok) => setTimeout(ok, falta));
  ultimaConsulta[rede.nome] = Date.now();
  const r = await fetch(rede.base + caminho, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; rastreio-ao-vivo)' }, cf: { cacheTtl: 10 } });
  if (!r.ok) throw new Error(`${rede.nome} respondeu ${r.status}`);
  return ((await r.json()).ac || []).filter((a) => a.lat != null && a.lon != null);
}

const FONTES = { hex: 'pelo código do transponder', callsign: 'pela identificação do voo', registration: 'pela matrícula' };

/** Procura a aeronave em cada rede, em ordem, até achar. Só dá erro se nenhuma rede respondeu. */
async function procurar(alvo, hex) {
  let erro = null;
  let respondeu = false;
  for (const rede of REDES) {
    try {
      const achou = await procurarEm(rede, alvo, hex);
      respondeu = true;
      if (achou) return { ...achou, fonte: `${achou.fonte} (${rede.nome})`, rede: rede.nome };
    } catch (e) { erro = e; }
  }
  if (!respondeu && erro) throw erro;
  return null;
}

/** Procura a aeronave numa rede. hex = código já conhecido (segue por ele primeiro). */
async function procurarEm(rede, alvo, hex) {
  const padrao = alvo === PSMGJ;
  const vistos = new Set(); // não repete a consulta do mesmo código na mesma rede
  const porHex = async (h) => {
    if (vistos.has(h)) return undefined;
    vistos.add(h);
    return (await api(rede, `/hex/${h}`))[0];
  };
  if (hex) {
    const a = await porHex(hex);
    // largou a matrícula esperada? (só na PS-MGJ: evita seguir outra aeronave por engano)
    if (a && !(padrao && a.r && a.r !== 'PS-MGJ')) return { ac: a, fonte: FONTES.hex };
  }
  for (const [tipo, v] of buscasDe(alvo)) {
    const a = (await api(rede, `/${tipo}/${encodeURIComponent(v)}`))[0];
    if (a) return { ac: a, fonte: FONTES[tipo] };
  }
  if (!padrao) return null;
  for (const h of HEX_CONHECIDOS) {
    const a = await porHex(h);
    if (a) return { ac: a, fonte: 'por um código já conhecido' };
  }
  if (!rede.porTipo) return null;
  // último recurso: um único Bell 407 com código brasileiro e sem outra matrícula
  const cands = (await api(rede, '/type/B407')).filter((a) => {
    const n = parseInt(a.hex, 16);
    return n >= BRASIL[0] && n <= BRASIL[1] && (!a.r || a.r === 'PS-MGJ');
  });
  return cands.length === 1 ? { ac: cands[0], fonte: 'como Bell 407 brasileiro sem outra matrícula' } : null;
}

function ponto(ac, agora) {
  const t = Math.round(agora - (ac.seen_pos || 0) * 1000);
  const alt = ac.alt_baro === 'ground' ? 0 : ac.alt_baro ?? ac.alt_geom ?? null;
  return {
    t, lat: ac.lat, lon: ac.lon, alt, solo: ac.alt_baro === 'ground', gs: ac.gs ?? null, rumo: ac.track ?? ac.true_heading ?? null,
    ident: (ac.flight || '').trim() || null, matricula: ac.r || null, tipo: ac.t || null, hex: ac.hex,
  };
}

async function lerEstado(env) {
  return (await env.RASTRO.get(PADRAO, 'json')) || { hex: null, fonte: null, ultimo: null, rastro: [] };
}

/** Rodada do cron: grava só se houver posição nova. */
async function rodada(env) {
  if (env.ALVO) PADRAO = env.ALVO;
  if (env.ATE && Date.now() > Date.parse(env.ATE)) return; // acompanhamento encerrado
  const e = await lerEstado(env);
  const achou = await procurar(PADRAO, e.hex);
  if (!achou) return;
  const u = ponto(achou.ac, Date.now());
  const ant = e.rastro[e.rastro.length - 1];
  if (ant && u.t - ant[0] < 20e3) return; // nada novo desde a última rodada
  e.hex = u.hex; e.fonte = achou.fonte; e.ultimo = u;
  e.rastro.push([u.t, +u.lat.toFixed(5), +u.lon.toFixed(5), u.alt]);
  if (e.rastro.length > MAX_PONTOS) e.rastro.splice(0, e.rastro.length - MAX_PONTOS);
  await env.RASTRO.put(PADRAO, JSON.stringify(e));
}

function cors(req) {
  const o = req.headers.get('origin');
  return o && ORIGENS.includes(o) ? { 'access-control-allow-origin': o, vary: 'origin' } : {};
}
const json = (req, corpo, codigo = 200) => new Response(JSON.stringify(corpo), {
  status: codigo, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...cors(req) },
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (env.ALVO) PADRAO = env.ALVO;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors(req), 'access-control-allow-methods': 'GET' } });
    if (url.pathname.replace(/\/+$/, '') !== '/ao-vivo' || req.method !== 'GET') return json(req, { erro: 'não encontrado' }, 404);
    const alvo = (url.searchParams.get('alvo') || PADRAO).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12) || PADRAO;
    const desde = +url.searchParams.get('desde') || 0;
    const agora = Date.now();
    try {
      if (alvo === PADRAO) {
        const [e, pousos] = await Promise.all([lerEstado(env), env.RASTRO.get(POUSOS, 'json')]);
        return json(req, { alvo, agora, hex: e.hex, fonte: e.fonte, ultimo: e.ultimo, erro: null, rastro: e.rastro.filter((p) => p[0] > desde), pousos });
      }
      // teste com outra aeronave: na hora, sem guardar (o rastro é montado pela própria página)
      const achou = await procurar(alvo, null);
      const u = achou ? ponto(achou.ac, agora) : null;
      return json(req, { alvo, agora, hex: u?.hex ?? null, fonte: achou?.fonte ?? null, ultimo: u, erro: null,
        rastro: u && u.t > desde ? [[u.t, +u.lat.toFixed(5), +u.lon.toFixed(5), u.alt]] : [] });
    } catch (err) {
      return json(req, { alvo, agora, hex: null, fonte: null, ultimo: null, erro: String(err.message || err), rastro: [] });
    }
  },
  async scheduled(evento, env, ctx) {
    ctx.waitUntil(rodada(env));
  },
};
