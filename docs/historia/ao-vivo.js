// Camada "ao vivo" do mapa da rota: posição real da aeronave (ADS-B) + rastro do que já voou.
// Uso: AO_VIVO.iniciar(base, { url }) depois de ROTA_BASE.montar(); url = endereço do /ao-vivo
// (protótipo: servidor local ferramentas/ao-vivo-servidor.mjs; portal: Worker heli-ao-vivo na Cloudflare).
// ?alvo=GLO2116 | PS-GPO | e4a0dd segue outra aeronave (teste). ?debug=1 mostra o campo para trocar. ?vivo=1 abre já no ao vivo.
// No portal a página roda num iframe: os parâmetros valem no endereço da página principal.
window.AO_VIVO = { iniciar(base, opcoes = {}) {
  const URL_API = opcoes.url || '/ao-vivo';
  let busca = location.search;
  try { if (parent !== window) busca += '&' + parent.location.search.slice(1); } catch (e) { /* outra origem */ }
  const q = new URLSearchParams(busca);
  const DEBUG = q.get('debug') === '1';
  const PADRAO = 'PSMGJ';
  let alvo = (q.get('alvo') || PADRAO).toUpperCase().replace(/\s+/g, '');
  const VIVO_ATE = 90e3;   // até 90 s sem posição nova ainda conta como "ao vivo"
  const FALHA = 15 * 60e3; // buraco maior que isso no rastro = trecho sem sinal (linha tracejada)
  const BUSCA = opcoes.intervalo || 15e3; // no portal, 30 s (o Worker atualiza a cada minuto)

  const M = base.mapa, svg = document.getElementById('mapa'), palco = base.palco;
  const { ROTA } = window.H, esc = window.UI.esc;

  // ---------- desenho no mapa ----------
  const g = M.el('g', { class: 'ao-vivo' }, svg);
  const linhaFalha = M.el('path', { class: 'rastro-falha', d: '' }, g);
  const linha = M.el('path', { class: 'rastro-vivo', d: '' }, g);
  const marca = M.el('g', { class: 'vivo-marca', style: 'display:none' }, g);
  marca.innerHTML = `<circle class="vivo-pulso" r="13"/><circle class="vivo-disco" r="8"/>
    <g class="vivo-seta"><path d="M0 -6.5 L4.5 5 L0 2.6 L-4.5 5 Z"/></g><text class="vivo-rot" x="12" y="4"></text>`;
  const seta = marca.querySelector('.vivo-seta'), rot = marca.querySelector('.vivo-rot');

  // ---------- cabeçalho e cartão ----------
  // protótipo: antes do selo "Miguel · acesso total"; portal: antes da data, à direita do cabeçalho
  document.querySelector('.site-in .quem, .top .stamp').insertAdjacentHTML('beforebegin',
    '<button class="vivo-pill aguardando" id="vivoPill" type="button"><i></i><span>Ao vivo</span></button>');
  palco.insertAdjacentHTML('beforeend', '<div class="vivo-cartao" id="vivoCartao" hidden></div>');
  const pill = document.getElementById('vivoPill'), cartao = document.getElementById('vivoCartao');
  cartao.innerHTML = `<button type="button" class="vivo-x" data-vivo="fechar" aria-label="Fechar">×</button>
    <div class="vivo-corpo"></div>
    <div class="vivo-acoes"><button type="button" data-vivo="seguir" hidden></button><button type="button" data-vivo="fechar">Voltar à história</button></div>
    ${DEBUG ? `<form class="vivo-teste" data-vivo-form><label>Teste: seguir outra aeronave</label>
      <div><input name="alvo" value="${esc(alvo === PADRAO ? '' : alvo)}" placeholder="GLO2116, PS-GPO ou e4a0dd" autocomplete="off"><button>Seguir</button></div>
      <small>Use o indicativo (callsign) ou a matrícula que o Flightradar mostra. Vazio = PS-MGJ.</small></form>` : ''}
    <div class="vivo-fonte">Sinal ADS-B recebido por antenas voluntárias (adsb.lol)</div>`;
  const cartaoCorpo = cartao.querySelector('.vivo-corpo'), btSeguir = cartao.querySelector('[data-vivo="seguir"]');
  let corpoAnt = '';

  let dados = null, rastro = [], erroRede = null, seguindo = false, aberto = false;

  const fmtN = (n) => Math.round(n).toLocaleString('pt-BR');
  const hora = (t) => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const dia = (t) => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
  function ha(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s} s`;
    const m = Math.round(s / 60); if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60); return `${h} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}`;
  }
  function km(a, b, c, d) {
    const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(x));
  }
  function perto(lat, lon) {
    let m = null;
    ROTA.forEach((p) => { const d = km(lat, lon, p.lat, p.lon); if (!m || d < m.d) m = { p, d }; });
    if (!m || m.d > 400) return null;
    return m.d < 8 ? `em ${m.p.nome}` : `a ${fmtN(m.d)} km de ${m.p.nome}`;
  }
  const nomeAlvo = () => alvo === PADRAO ? 'PS-MGJ' : alvo;
  const estado = () => {
    if (erroRede || dados?.erro) return dados?.ultimo ? 'sem-sinal' : 'erro';
    if (!dados?.ultimo) return 'aguardando';
    return Date.now() - dados.ultimo.t < VIVO_ATE ? 'vivo' : 'sem-sinal';
  };

  function desenharRastro() {
    let d = '', df = '';
    rastro.forEach(([t, lat, lon], i) => {
      const [x, y] = M.xy(lat, lon), xy = `${x.toFixed(2)} ${y.toFixed(2)}`;
      const ant = rastro[i - 1];
      if (!ant) { d += `M${xy}`; return; }
      if (t - ant[0] > FALHA) { const [ax, ay] = M.xy(ant[1], ant[2]); df += `M${ax.toFixed(2)} ${ay.toFixed(2)}L${xy}`; d += `M${xy}`; }
      else d += `L${xy}`;
    });
    linha.setAttribute('d', d); linhaFalha.setAttribute('d', df);
  }

  function pintar() {
    const st = estado(), u = dados?.ultimo, agora = Date.now();
    pill.className = `vivo-pill ${st}${aberto ? ' on' : ''}`;
    pill.querySelector('span').textContent =
      st === 'vivo' ? `Ao vivo · ${nomeAlvo()}` :
      st === 'sem-sinal' ? `Sem sinal desde ${agora - u.t > 20 * 3600e3 ? dia(u.t) + ' ' : ''}${hora(u.t)}` :
      st === 'erro' ? 'Rastreio indisponível' : `Ao vivo · aguardando ${nomeAlvo()}`;
    marca.style.display = u ? '' : 'none';
    marca.classList.toggle('velho', st !== 'vivo');
    if (u) rot.textContent = st === 'vivo' ? 'AO VIVO' : `${hora(u.t)}`;
    if (!aberto) return;

    let corpo;
    if (st === 'aguardando' || (st === 'erro' && !u)) {
      corpo = st === 'erro'
        ? `<p>Não foi possível consultar o sinal agora (${esc(erroRede || dados?.erro || '')}). Tento de novo a cada ${BUSCA / 1000} s.</p>`
        : `<p>Ainda não apareceu nenhum sinal de <b>${esc(nomeAlvo())}</b>. O ponto entra no mapa sozinho quando a aeronave ligar o transponder.</p>
           <p class="mudo">Antes da decolagem, ou com a aeronave no hangar, é normal não haver sinal.</p>`;
    } else {
      const onde = perto(u.lat, u.lon);
      const ident = [u.ident, u.matricula && u.matricula.replace('-', '') !== (u.ident || '') ? u.matricula : null, u.tipo].filter(Boolean).join(' · ');
      corpo = `<div class="vivo-num">
          <div><b>${u.solo ? 'no solo' : u.alt != null ? fmtN(u.alt) : '—'}</b><span>${u.solo ? '&nbsp;' : 'pés'}</span></div>
          <div><b>${u.gs != null ? fmtN(u.gs) : '—'}</b><span>nós${u.gs != null ? ` · ${fmtN(u.gs * 1.852)} km/h` : ''}</span></div>
        </div>
        <p>${st === 'vivo' ? `Posição de <b>há ${ha(agora - u.t)}</b>` : `<b>Sem sinal há ${ha(agora - u.t)}</b> · última posição às ${hora(u.t)}${agora - u.t > 20 * 3600e3 ? ` de ${dia(u.t)}` : ''}`}${onde ? `, ${esc(onde)}` : ''}.</p>
        ${st === 'sem-sinal' ? '<p class="mudo">Em boa parte da rota não há antena por perto (mar do Caribe, Guianas, interior do Pará e do Tocantins). O ponto volta sozinho quando o sinal voltar.</p>' : ''}
        <p class="mudo">${esc(ident)}${dados.fonte ? ` · achado ${esc(dados.fonte)}` : ''}</p>`;
    }
    const html = `<div class="vivo-cab"><span class="vivo-tit"><i class="${st}"></i>${esc(nomeAlvo())}${st === 'vivo' ? ' ao vivo' : ''}</span></div>${corpo}`;
    if (html !== corpoAnt) { cartaoCorpo.innerHTML = html; corpoAnt = html; }
    btSeguir.hidden = !u;
    btSeguir.classList.toggle('on', seguindo);
    btSeguir.textContent = seguindo ? 'Seguindo no mapa' : 'Mostrar no mapa';
  }

  // ---------- câmera: seguir a posição ao vivo ----------
  const alvoOrig = M.alvo;
  let ultimoPedido = { cam: 'geral', rota: 0 };
  M.alvo = (o) => { ultimoPedido = o; alvoOrig(seguindo && dados?.ultimo ? { cam: { lat: dados.ultimo.lat, lon: dados.ultimo.lon, larg: 5 }, rota: o.rota } : o); };
  function seguir(sim) { seguindo = sim; M.alvo(ultimoPedido); pintar(); }
  // qualquer rolagem devolve a câmera para a história
  ['wheel', 'touchmove'].forEach((ev) => addEventListener(ev, () => { if (seguindo) seguir(false); }, { capture: true, passive: true }));
  addEventListener('keydown', (e) => { if (seguindo && ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Home', 'End'].includes(e.key)) seguir(false); }, true);

  pill.addEventListener('click', () => {
    aberto = !aberto; cartao.hidden = !aberto;
    seguir(aberto && !!dados?.ultimo);
  });
  cartao.addEventListener('click', (e) => {
    const b = e.target.closest('[data-vivo]'); if (!b) return;
    if (b.dataset.vivo === 'fechar') { aberto = false; cartao.hidden = true; seguir(false); }
    if (b.dataset.vivo === 'seguir') seguir(!seguindo);
  });
  cartao.addEventListener('submit', (e) => {
    e.preventDefault();
    const novo = (new FormData(e.target).get('alvo') || '').toString().toUpperCase().replace(/\s+/g, '') || PADRAO;
    if (novo === alvo) return;
    alvo = novo; dados = null; rastro = []; desenharRastro();
    const u = new URL(location.href); if (alvo === PADRAO) u.searchParams.delete('alvo'); else u.searchParams.set('alvo', alvo);
    history.replaceState(null, '', u);
    buscar(true);
  });

  // ---------- busca ----------
  let timer = 0;
  async function buscar(trocou) {
    clearTimeout(timer);
    const pedido = alvo;
    try {
      const desde = rastro.length ? rastro[rastro.length - 1][0] : 0;
      const r = await fetch(`${URL_API}?alvo=${encodeURIComponent(pedido)}&desde=${desde}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (pedido !== alvo) return; // trocou de alvo no meio do caminho
      erroRede = null; dados = d;
      // só pontos novos (num alvo de teste o Worker devolve sempre o ponto atual)
      const novos = (d.rastro || []).filter((p) => !rastro.length || p[0] > rastro[rastro.length - 1][0]);
      if (novos.length) { rastro.push(...novos); desenharRastro(); }
      if (trocou && d.ultimo && aberto) seguir(true);
      else if (seguindo) M.alvo(ultimoPedido); // acompanha o ponto
    } catch (err) {
      erroRede = location.protocol === 'file:' ? 'abra pelo servidor local (ferramentas/ao-vivo-servidor.mjs)' : String(err.message || err);
    }
    pintar();
    timer = setTimeout(buscar, BUSCA);
  }

  // marcador acompanha o zoom (tamanho constante na tela)
  function quadro() {
    const u = dados?.ultimo;
    if (u) {
      const k = parseFloat(svg.style.getPropertyValue('--k')) || 0.2, [x, y] = M.xy(u.lat, u.lon);
      marca.setAttribute('transform', `translate(${x.toFixed(2)} ${y.toFixed(2)}) scale(${k.toFixed(4)})`);
      seta.setAttribute('transform', `rotate(${u.rumo || 0})`);
    }
    requestAnimationFrame(quadro);
  }
  requestAnimationFrame(quadro);
  setInterval(pintar, 1000);
  // ?vivo=1: já abre com o cartão aberto (link direto para o acompanhamento)
  if (q.get('vivo') === '1') { aberto = true; cartao.hidden = false; }
  buscar(true);
} };
