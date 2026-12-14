// Acompanhamento da PS-MGJ: mapa (Leaflet) com a rota planejada, o rastro real e a posição ao vivo.
// Rota: window.H (dados-historia.js, o mesmo conteúdo do Planejamento do portal).
// Posição e rastro: Worker heli-ao-vivo (GET /ao-vivo?desde=<ms> devolve a última posição e só os pontos novos).
// ?alvo=GLO2116 | PS-GPO | e4a0dd segue outra aeronave (teste; o Worker não guarda rastro de teste).
// ?api=<endereço> troca o endereço do Worker.
(function () {
  const { ROTA } = window.H;
  const q = new URLSearchParams(location.search);
  const API = q.get('api') || 'https://heli-ao-vivo.braga-miguel-o.workers.dev/ao-vivo';
  const PADRAO = 'PSMGJ';
  const ALVO = (q.get('alvo') || PADRAO).toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 12) || PADRAO;
  const EH_PSMGJ = ALVO === PADRAO;
  const BUSCA = 30e3;      // o Worker grava um ponto por minuto
  const VIVO_ATE = 3 * 60e3; // posição com menos de 3 min ainda conta como "ao vivo"
  const FALHA = 15 * 60e3; // buraco maior que isso no rastro = trecho sem sinal (tracejado)
  const TZ = 'America/Sao_Paulo';
  const COR = { vivo: '#4ec9a0', velho: '#e8825a', plano: '#e0a84a' };

  // ---------- utilidades ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmtN = (n, d = 0) => Number(n).toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d });
  const hora = (t) => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
  const dia = (t) => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: TZ });
  const hojeDDMM = () => dia(Date.now());
  function ha(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return `${s} s`;
    const m = Math.round(s / 60); if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60); if (h < 48) return `${h} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}`;
    return `${Math.round(h / 24)} dias`;
  }
  function km(a, b, c, d) {
    const r = Math.PI / 180, x = Math.sin((c - a) * r / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin((d - b) * r / 2) ** 2;
    return 12742 * Math.asin(Math.sqrt(x));
  }
  // dd/mm → número comparável (mês*100 + dia); dez/26 e jan/27 ficam em ordem
  const ordemDia = (s) => { const [d, m] = s.split('/').map(Number); return (m < 6 ? m + 12 : m) * 100 + d; };
  const rumoTexto = (g) => ['N', 'NE', 'L', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(((g % 360) + 360) % 360 / 45) % 8];

  // ---------- mapa e camadas ----------
  const mapa = L.map('mapa', { zoomControl: true, worldCopyJump: true, minZoom: 3, preferCanvas: false });
  const camadas = {
    // fundo escuro da Esri (sem chave) + nomes por cima; o da CARTO passou a exigir chave
    'Escuro': L.layerGroup([
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
        maxNativeZoom: 16, maxZoom: 19, attribution: 'Mapa &copy; Esri, HERE, Garmin, &copy; OpenStreetMap' }),
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}', {
        maxNativeZoom: 16, maxZoom: 19, opacity: .8 }),
    ]),
    'Mapa': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }),
    'Satélite': L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxZoom: 18, attribution: 'Imagens &copy; Esri' }),
  };
  const CHAVE_CAMADA = 'heli_acomp_camada';
  (camadas[localStorage.getItem(CHAVE_CAMADA)] || camadas.Escuro).addTo(mapa);
  L.control.layers(camadas, null, { position: 'topright', collapsed: true }).addTo(mapa);
  mapa.on('baselayerchange', (e) => localStorage.setItem(CHAVE_CAMADA, e.name));
  L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(mapa);

  mapa.createPane('plano').style.zIndex = 410;
  mapa.createPane('rastro').style.zIndex = 420;

  // ---------- rota planejada ----------
  const iVit = ROTA.findIndex((p) => p.cod === 'SBVT');
  const ll = (p) => [p.lat, p.lon];
  L.polyline(ROTA.slice(0, iVit + 1).map(ll), { pane: 'plano', color: COR.plano, weight: 2, opacity: .85, dashArray: '7 7', interactive: false }).addTo(mapa);
  L.polyline(ROTA.slice(iVit).map(ll), { pane: 'plano', color: COR.plano, weight: 1.6, opacity: .5, dashArray: '3 7', interactive: false }).addTo(mapa);

  const vistos = new Set();
  ROTA.forEach((p) => {
    if (vistos.has(p.cod)) return; vistos.add(p.cod);
    const m = L.circleMarker(ll(p), { pane: 'plano', radius: 4.5, color: COR.plano, weight: 1.6, fillColor: '#0b1118', fillOpacity: 1 }).addTo(mapa);
    const rotulo = `${esc(p.cod === 'HPRK' ? 'Helipark' : p.cod)}${p.dia ? `<b>${esc(p.dia)}</b>` : ''}`;
    m.bindTooltip(rotulo, { permanent: true, direction: 'right', offset: [7, 0], className: 'rot-parada' });
    m.bindPopup(`<span class="pp-cod">${esc(p.cod)}</span> · ${esc(p.nome)}<br>${esc(p.onde)}${p.aprox ? ' (posição aproximada)' : ''}
      ${p.dia ? `<br><b>${esc(p.dia)}</b>${p.obs ? ` · ${esc(p.obs)}` : ''}` : p.obs ? `<br>${esc(p.obs)}` : '<br><span class="pp-mudo">data ainda não definida</span>'}`);
    m.on('mouseover', () => m.getTooltip()?.getElement()?.classList.add('mostrar'));
    m.on('mouseout', () => m.getTooltip()?.getElement()?.classList.remove('mostrar'));
  });
  const ajustarRotulos = () => mapa.getContainer().classList.toggle('zoom-baixo', mapa.getZoom() < 5);
  mapa.on('zoomend', ajustarRotulos);

  // ---------- rastro real ----------
  const grupoRastro = L.layerGroup().addTo(mapa);
  const grupoPousos = L.layerGroup().addTo(mapa);
  let rastro = []; // [t, lat, lon, alt] — só sinal ADS-B recebido de verdade
  // pousos/decolagens confirmados por fora do ADS-B (Worker, chave POUSOS): ligam os trechos sem sinal
  let pousos = null, pousosJSON = '';
  function pontosPousos() {
    if (!pousos?.voos?.length) return [];
    const A = pousos.aeroportos || {}, pts = [];
    pousos.voos.forEach((v) => {
      if (v.de && A[v.de] && v.sai) pts.push([v.sai, A[v.de].lat, A[v.de].lon, null, { tipo: 'sai', cod: v.de, v }]);
      if (v.para && A[v.para] && v.chega) pts.push([v.chega, A[v.para].lat, A[v.para].lon, null, { tipo: 'chega', cod: v.para, v }]);
    });
    return pts;
  }
  // rastro ADS-B + pousos em ordem de tempo; ponto de pouso tem o 5º campo
  function caminho() {
    const pp = pontosPousos();
    return pp.length ? [...rastro, ...pp].sort((a, b) => a[0] - b[0]) : rastro;
  }
  const nomeAero = (cod) => pousos?.aeroportos?.[cod]?.nome || cod;
  function desenharRastro() {
    grupoRastro.clearLayers();
    const pts = caminho();
    let trecho = [];
    const fechar = () => { if (trecho.length > 1) L.polyline(trecho, { pane: 'rastro', color: COR.vivo, weight: 3, opacity: .95, lineJoin: 'round', interactive: false }).addTo(grupoRastro); };
    pts.forEach((p, i) => {
      const ant = pts[i - 1];
      // sem sinal (buraco no rastro) ou trecho ligado por um pouso: tracejado
      if (ant && (p[0] - ant[0] > FALHA || p[4] || ant[4])) {
        fechar(); trecho = [];
        L.polyline([[ant[1], ant[2]], [p[1], p[2]]], { pane: 'rastro', color: COR.vivo, weight: 2, opacity: .6, dashArray: '4 6', interactive: false }).addTo(grupoRastro);
      }
      trecho.push([p[1], p[2]]);
    });
    fechar();
  }
  function desenharPousos() {
    grupoPousos.clearLayers();
    const porAero = {};
    pontosPousos().forEach((p) => (porAero[p[4].cod] ||= []).push(p));
    Object.entries(porAero).forEach(([cod, lista]) => {
      const a = pousos.aeroportos[cod];
      const linhas = lista.map(([t, , , , i]) => `${i.tipo === 'sai' ? 'saída' : 'chegada'} ${dia(t)} às ${hora(t)}${i.tipo === 'chega' && i.v.obs ? ` <span class="pp-mudo">(${esc(i.v.obs)})</span>` : ''}`);
      L.circleMarker([a.lat, a.lon], { pane: 'rastro', radius: 3.6, color: COR.vivo, weight: 1.5, fillColor: COR.vivo, fillOpacity: .9 })
        .bindPopup(`<span class="pp-cod">${esc(cod)}</span> · ${esc(a.nome)}<br>${linhas.join('<br>')}<br><span class="pp-mudo">pouso confirmado pelo ${esc(pousos.fonte || 'Flightradar24')}, sem sinal ADS-B nosso</span>`)
        .addTo(grupoPousos);
    });
  }
  // posição mais recente que se conhece: o último sinal ADS-B ou, se for mais novo, o último pouso/decolagem
  function conhecida() {
    const u = dados?.ultimo, pp = pontosPousos().sort((a, b) => a[0] - b[0]), p = pp[pp.length - 1];
    if (p && (!u || p[0] > u.t)) return { t: p[0], lat: p[1], lon: p[2], pouso: p[4] };
    return u ? { t: u.t, lat: u.lat, lon: u.lon, pouso: null } : null;
  }

  // dica ao passar o mouse sobre o rastro: hora e altitude do ponto mais próximo
  const dica = L.tooltip({ className: 'dica', direction: 'top', offset: [0, -8] });
  let quadroDica = 0;
  mapa.on('mousemove', (e) => {
    cancelAnimationFrame(quadroDica);
    quadroDica = requestAnimationFrame(() => {
      const pts = caminho();
      if (!pts.length) return;
      const alvo = e.containerPoint; let melhor = null;
      for (const p of pts) {
        const c = mapa.latLngToContainerPoint([p[1], p[2]]), d = (c.x - alvo.x) ** 2 + (c.y - alvo.y) ** 2;
        if (d < 100 && (!melhor || d < melhor.d)) melhor = { p, d };
      }
      if (!melhor) { mapa.closeTooltip(dica); return; }
      const [t, lat, lon, alt, pouso] = melhor.p;
      dica.setLatLng([lat, lon]).setContent(pouso
        ? `${pouso.tipo === 'sai' ? 'Decolou de' : 'Pousou em'} ${esc(nomeAero(pouso.cod))} (${esc(pouso.cod)})<small>${dia(t)} às ${hora(t)} · ${esc(pousos.fonte || 'Flightradar24')}</small>`
        : `${dia(t)} às ${hora(t)}<small>${alt == null ? 'altitude desconhecida' : alt === 0 ? 'no solo' : `${fmtN(alt)} pés`}</small>`);
      if (!mapa.hasLayer(dica)) dica.addTo(mapa);
    });
  });
  mapa.on('mouseout', () => mapa.closeTooltip(dica));

  // ---------- aeronave ----------
  const SVG_HELI = `<svg viewBox="0 0 40 40" aria-hidden="true">
    <circle class="pulso" cx="20" cy="20" r="14"/>
    <circle class="rotor" cx="20" cy="17" r="13"/>
    <g class="corpo"><ellipse cx="20" cy="17" rx="4.4" ry="7.2"/><rect x="19.1" y="23" width="1.8" height="11" rx=".9"/><rect x="16" y="32.4" width="8" height="1.8" rx=".9"/></g>
  </svg>`;
  const icone = L.divIcon({ className: 'aeronave', iconSize: [40, 40], iconAnchor: [20, 20], html: `<div class="gira">${SVG_HELI}</div><div class="rot"></div>` });
  const marcaAeronave = L.marker([0, 0], { icon: icone, zIndexOffset: 1000, keyboard: false });
  marcaAeronave.on('click', () => { seguindo = true; centrar(); pintar(); });

  // ---------- estado e busca ----------
  let dados = null, erroRede = null, seguindo = false, enquadrado = false;
  const estado = () => {
    if (erroRede || dados?.erro) return dados?.ultimo ? 'sem-sinal' : 'erro';
    if (!dados?.ultimo) return 'aguardando';
    return Date.now() - dados.ultimo.t < VIVO_ATE ? 'vivo' : 'sem-sinal';
  };
  function perto(lat, lon) {
    let m = null;
    ROTA.forEach((p) => { const d = km(lat, lon, p.lat, p.lon); if (!m || d < m.d) m = { p, d }; });
    if (!m || m.d > 600) return null;
    return m.d < 8 ? `em ${m.p.nome} (${m.p.cod})` : `a ${fmtN(m.d)} km de ${m.p.nome} (${m.p.cod})`;
  }
  function distanciaVoada() {
    let s = 0;
    const pts = caminho();
    for (let i = 1; i < pts.length; i++) s += km(pts[i - 1][1], pts[i - 1][2], pts[i][1], pts[i][2]);
    return s;
  }

  function centrar() {
    const u = conhecida(); if (!u) return;
    mapa.setView([u.lat, u.lon], Math.max(mapa.getZoom(), 8), { animate: true });
  }
  function verRota() {
    seguindo = false;
    mapa.fitBounds(L.latLngBounds(ROTA.map(ll)), { padding: [40, 40] });
    pintar();
  }
  function verVoo() {
    seguindo = false;
    const pts = caminho().map((p) => [p[1], p[2]]);
    if (dados?.ultimo) pts.push([dados.ultimo.lat, dados.ultimo.lon]);
    if (pts.length) mapa.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 10 });
    pintar();
  }
  mapa.on('dragstart', () => { if (seguindo) { seguindo = false; pintar(); } });

  // ---------- plano por dia ----------
  const DIAS = (() => {
    const lista = [];
    ROTA.forEach((p, i) => {
      if (i === 0) return;
      const chave = p.dia || '';
      const atual = lista[lista.length - 1];
      if (atual && atual.dia === chave) atual.pts.push(p);
      else lista.push({ dia: chave, de: ROTA[i - 1], pts: [p] });
    });
    // depois de Vitória (Rio, Helipark, Rio) não é traslado: fica fora da lista
    const iFim = lista.findIndex((d) => d.pts.some((p) => p.cod === 'SBVT'));
    if (iFim >= 0) { const d = lista[iFim]; d.pts = d.pts.slice(0, d.pts.findIndex((p) => p.cod === 'SBVT') + 1); lista.length = iFim + 1; }
    return lista;
  })();

  // ---------- painel ----------
  const corpo = document.getElementById('painelCorpo'), selo = document.getElementById('estado');
  let htmlAnt = '';
  function pintar() {
    const st = estado(), u = dados?.ultimo, agora = Date.now();
    selo.className = `estado ${st}`;
    selo.querySelector('span').textContent =
      st === 'vivo' ? 'Ao vivo' :
      st === 'sem-sinal' ? `Sem sinal desde ${agora - u.t > 20 * 3600e3 ? dia(u.t) + ' ' : ''}${hora(u.t)}` :
      st === 'erro' ? 'Rastreio indisponível' : 'Aguardando sinal';

    // pouso/decolagem confirmado mais novo que o último sinal ADS-B: a aeronave é mostrada no aeroporto
    const k = conhecida(), pz = st !== 'vivo' ? k?.pouso : null;
    const quando = (t) => `${agora - t > 20 * 3600e3 ? dia(t) + ' ' : ''}${hora(t)}`;
    if (u || pz) {
      if (!mapa.hasLayer(marcaAeronave)) marcaAeronave.addTo(mapa);
      marcaAeronave.setLatLng(pz ? [k.lat, k.lon] : [u.lat, u.lon]);
      const el = marcaAeronave.getElement();
      if (el) {
        el.classList.toggle('velho', st !== 'vivo');
        el.querySelector('.gira').style.transform = `rotate(${pz ? 0 : u.rumo || 0}deg)`;
        el.querySelector('.rot').innerHTML = `${esc(u?.ident || (EH_PSMGJ ? 'PS-MGJ' : ALVO))}<br><span>${pz ? `${pz.tipo === 'sai' ? 'decolou de' : 'pousou em'} ${esc(pz.cod)} ${quando(k.t)}`
          : st !== 'vivo' ? `último sinal ${quando(u.t)}`
          : u.solo ? 'no solo' : `${u.alt != null ? `${fmtN(u.alt)} pés` : '—'}${u.gs != null ? ` · ${fmtN(u.gs)} kt` : ''}`}</span>`;
      }
    }

    const nome = EH_PSMGJ ? 'PS-MGJ' : ALVO;
    let aviso;
    if (st === 'aguardando') aviso = `<div class="p-aviso">Ainda não chegou nenhum sinal de <b>${esc(nome)}</b>. A posição aparece sozinha quando o transponder ligar.</div>`;
    else if (st === 'erro' && !u) aviso = `<div class="p-aviso sem-sinal">Não foi possível consultar o sinal agora (${esc(erroRede || dados?.erro || '')}). Tento de novo a cada ${BUSCA / 1000} s.</div>`;
    else if (pz) {
      const nomeK = `${esc(nomeAero(pz.cod))} (${esc(pz.cod)})`;
      const oque = pz.tipo === 'sai'
        ? `decolou de ${nomeK} às ${hora(k.t)} de ${dia(k.t)}${pz.v.para ? ` para ${esc(nomeAero(pz.v.para))} (${esc(pz.v.para)})` : ', destino ainda não informado'}`
        : `pousou em ${nomeK} às ${hora(k.t)} de ${dia(k.t)}`;
      aviso = `<div class="p-aviso sem-sinal"><b>Sem sinal ADS-B${u ? ` desde ${dia(u.t)} às ${hora(u.t)}` : ''}</b>.
        Pelo ${esc(pousos.fonte || 'Flightradar24')}, a PS-MGJ ${oque}.
        Os trechos sem sinal aparecem tracejados, ligando os aeroportos (linha reta, não o caminho exato).</div>`;
    }
    else if (st === 'vivo') aviso = `<div class="p-aviso vivo"><b>Ao vivo</b> · posição de há ${ha(agora - u.t)}${perto(u.lat, u.lon) ? `, ${esc(perto(u.lat, u.lon))}` : ''}.</div>`;
    else aviso = `<div class="p-aviso sem-sinal"><b>Sem sinal há ${ha(agora - u.t)}</b> · última posição às ${hora(u.t)}${agora - u.t > 20 * 3600e3 ? ` de ${dia(u.t)}` : ''}${perto(u.lat, u.lon) ? `, ${esc(perto(u.lat, u.lon))}` : ''}.
      ${u.solo || (u.alt != null && u.alt < 300) ? 'Pelo último sinal estava pousando ou no solo.' : 'Em boa parte da rota não há antena por perto (mar do Caribe, Guianas, interior do Brasil); o sinal volta sozinho.'}</div>`;

    const voado = distanciaVoada();
    // com pouso mais novo, altitude/velocidade/rumo do último sinal ADS-B já não dizem nada: ficam fora
    const grade = u ? `<div class="p-grade">
        ${pz ? '' : `<div><div class="k">Altitude</div><div class="v">${u.solo ? 'no solo' : u.alt != null ? `${fmtN(u.alt)}<small>pés</small>` : '—'}</div></div>
        <div><div class="k">Velocidade</div><div class="v">${u.gs != null ? `${fmtN(u.gs)}<small>kt · ${fmtN(u.gs * 1.852)} km/h</small>` : '—'}</div></div>
        <div><div class="k">Rumo</div><div class="v">${u.rumo != null ? `${fmtN(u.rumo)}°<small>${rumoTexto(u.rumo)}</small>` : '—'}</div></div>`}
        <div><div class="k">${pz ? 'Último sinal ADS-B' : 'Último sinal'}</div><div class="v">${hora(u.t)}<small>${dia(u.t)}</small></div></div>
        ${pz ? `<div><div class="k">${pz.tipo === 'sai' ? 'Decolou de' : 'Pousou em'}</div><div class="v">${esc(pz.cod)}<small>${hora(k.t)} · ${dia(k.t)}</small></div></div>`
          : `<div class="largo"><div class="k">Posição</div><div class="v mono">${fmtN(u.lat, 4)}, ${fmtN(u.lon, 4)}</div></div>`}
        <div><div class="k">Voado</div><div class="v">${rastro.length > 1 ? `≈ ${fmtN(voado)}<small>km</small>` : '—'}</div></div>
        <div><div class="k">Desde</div><div class="v">${rastro.length ? `${dia(rastro[0][0])}<small>${hora(rastro[0][0])}</small>` : '—'}</div></div>
      </div>` : '';

    const hj = ordemDia(hojeDDMM());
    // hoje sem trecho no plano, no meio da viagem: linha "sem voo" antes do próximo dia planejado
    const comData = DIAS.filter((d) => d.dia);
    const iProx = DIAS.findIndex((d) => d.dia && ordemDia(d.dia) > hj);
    const semVooHoje = comData.length && !comData.some((d) => ordemDia(d.dia) === hj) && ordemDia(comData[0].dia) < hj && iProx >= 0;
    const linhaSemVoo = semVooHoje ? `<li class="hoje sem-voo"><span class="d">${esc(hojeDDMM())}</span>
        <span class="t">nenhum trecho informado para hoje<span class="o">próxima data no plano: ${esc(DIAS[iProx].dia)}</span></span></li>` : '';
    const dias = DIAS.map((d, i) => (i === iProx ? linhaSemVoo : '') + (() => {
      const cls = !d.dia ? 'sem-data' : ordemDia(d.dia) < hj ? 'passado' : ordemDia(d.dia) === hj ? 'hoje' : '';
      const obs = d.pts.filter((p) => p.obs && p.obs !== 'saída').map((p) => `${p.cod}: ${p.obs}`);
      return `<li class="${cls}" data-dia="${i}"><span class="d">${d.dia ? esc(d.dia) : 'a definir'}</span>
        <span class="t">${esc([d.de.cod, ...d.pts.map((p) => p.cod)].join(' → '))}${obs.map((o) => `<span class="o">${esc(o)}</span>`).join('')}</span></li>`;
    })()).join('');

    const html = `
      <div class="p-cab">
        <div><div class="p-mat">${esc(nome)}</div><div class="p-sub">${EH_PSMGJ ? 'Bell 407GXi · SPE Alderaan' : 'aeronave de teste'}</div></div>
        <div class="p-bandeira">${u?.ident ? `callsign <b>${esc(u.ident)}</b><br>` : EH_PSMGJ ? 'callsign <b>CFOFE</b><br>' : ''}${dados?.hex ? `hex <b>${esc(dados.hex.toUpperCase())}</b>` : EH_PSMGJ ? 'hex <b>E4A79C</b>' : ''}</div>
      </div>
      ${aviso}
      ${grade}
      <div class="p-botoes">
        ${u ? `<button type="button" data-acao="seguir" class="${seguindo ? 'on' : ''}">${seguindo ? 'Seguindo a aeronave' : 'Seguir a aeronave'}</button>` : ''}
        ${rastro.length ? '<button type="button" data-acao="voo">Só o voo</button>' : ''}
        <button type="button" data-acao="rota">Rota inteira</button>
      </div>
      <div class="p-sec"><h3>Plano do traslado</h3><ul class="dias">${dias}</ul></div>
      <div class="p-sec"><h3>Legenda</h3><div class="legenda">
        <span><i></i>voado (sinal ADS-B)</span><span><i class="falha"></i>trecho sem sinal${pousos?.voos?.length ? ' (reta entre aeroportos)' : ''}</span>
        ${pousos?.voos?.length ? `<span><i class="pouso"></i>pouso confirmado (${esc(pousos.fonte || 'Flightradar24')})</span>` : ''}
        <span><i class="plano"></i>rota planejada</span></div></div>
      <div class="p-rodape">Sinal ADS-B recebido por antenas voluntárias (adsb.lol e adsb.fi), guardado a cada minuto. Atualiza sozinho a cada ${BUSCA / 1000} s.
        ${pousos?.voos?.length ? `Pousos e decolagens sem sinal: ${esc(pousos.fonte || 'Flightradar24')}, conferido em ${dia(pousos.atualizado)} às ${hora(pousos.atualizado)}.` : ''}
        Horários de Brasília.${EH_PSMGJ ? ' Ver também no <a href="https://globe.adsbexchange.com/?icao=e4a79c" target="_blank" rel="noopener">ADS-B Exchange</a>.' : ''}</div>`;
    if (html !== htmlAnt) { corpo.innerHTML = html; htmlAnt = html; }
  }

  corpo.addEventListener('click', (e) => {
    const b = e.target.closest('[data-acao]');
    if (b) {
      if (b.dataset.acao === 'seguir') { seguindo = !seguindo; if (seguindo) centrar(); pintar(); }
      if (b.dataset.acao === 'voo') verVoo();
      if (b.dataset.acao === 'rota') verRota();
      return;
    }
    const li = e.target.closest('[data-dia]');
    if (li) {
      const d = DIAS[+li.dataset.dia]; seguindo = false;
      mapa.fitBounds(L.latLngBounds([d.de, ...d.pts].map(ll)), { padding: [50, 50], maxZoom: 9 });
      pintar();
    }
  });
  const painel = document.getElementById('painel');
  document.getElementById('alca').addEventListener('click', () => { painel.classList.toggle('alto'); setTimeout(() => mapa.invalidateSize(), 300); });

  let timer = 0;
  async function buscar() {
    clearTimeout(timer);
    try {
      const desde = rastro.length ? rastro[rastro.length - 1][0] : 0;
      const r = await fetch(`${API}?alvo=${encodeURIComponent(ALVO)}&desde=${desde}`, { cache: 'no-store' });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      erroRede = null; dados = d;
      const novos = (d.rastro || []).filter((p) => !rastro.length || p[0] > rastro[rastro.length - 1][0]);
      const pj = JSON.stringify(d.pousos || null), mudouPousos = pj !== pousosJSON;
      if (mudouPousos) { pousosJSON = pj; pousos = d.pousos || null; desenharPousos(); }
      if (novos.length) rastro.push(...novos);
      if (novos.length || mudouPousos) desenharRastro();
      if (!enquadrado) { enquadrado = true; if (d.ultimo || pousos?.voos?.length) verVoo(); }
      else if (seguindo) centrar();
    } catch (err) {
      erroRede = location.protocol === 'file:' ? 'abra pelo servidor local (127.0.0.1:8780)' : String(err.message || err);
      if (!enquadrado) { enquadrado = true; verRota(); }
    }
    pintar();
    timer = setTimeout(buscar, BUSCA);
  }

  // portal: a aba fica escondida e reaparece; o mapa precisa remedir a área
  window.ACOMPANHAMENTO = { reajustar: () => mapa.invalidateSize() };

  verRota(); ajustarRotulos();
  setInterval(pintar, 1000);
  buscar();
})();
