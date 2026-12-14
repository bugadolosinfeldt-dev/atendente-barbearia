// Atendente de WhatsApp para barbearias — Arthur Automacoes
// Roda com Node 18+ sem dependências. Variáveis de ambiente:
//   WA_TOKEN        token da API do WhatsApp (Meta)
//   VERIFY_TOKEN    senha que você escolhe para o webhook
//   ANTHROPIC_KEY   (opcional) chave da IA para entender mensagens escritas
//   PORT            porta do servidor (padrão 3000)
//   MOCK=1          modo teste: não envia nada, só imprime
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const MOCK = process.env.MOCK === '1';
const DATA = path.join(__dirname, 'data', 'agenda.json');
const GRAPH = 'https://graph.facebook.com/v21.0';

// ---------- barbearias (uma por arquivo em config/) ----------
const shops = {};
// arquivos de barbearia: pasta config/ ou arquivos barbearia-*.json na raiz
const cfgFiles = [];
for (const dir of [path.join(__dirname, 'config'), __dirname]) {
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) if (/^barbearia-.*\.json$/.test(f)) cfgFiles.push(path.join(dir, f));
}
for (const file of cfgFiles) {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  c.avisarBarbeiro = c.avisarBarbeiro || process.env.AVISAR_BARBEIRO || '';
  shops[c.phoneNumberId] = c;
}

// ---------- agenda salva em arquivo ----------
fs.mkdirSync(path.dirname(DATA), { recursive: true });
let db = { bookings: [] };
try { db = JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch {}
const save = () => fs.writeFileSync(DATA, JSON.stringify(db, null, 1));

const STATUS = { iniciado: new Date().toISOString(), barbearias: Object.keys(shops), ultimoWebhook: null, ultimaMensagem: null, ultimoErro: null, enviosOk: 0, ultimosStatus: [] };
console.log('Barbearias carregadas:', Object.keys(shops));

// ---------- datas no horário de Brasília (UTC-3, sem horário de verão) ----------
const SP = 3 * 3600e3;
const spNow = () => new Date(Date.now() - SP);                 // campos UTC = hora de Brasília
const ymd = d => d.toISOString().slice(0, 10);
const toMin = h => { const [a, b] = h.split(':').map(Number); return a * 60 + b; };
const toHH = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
const DIAS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const ddmm = s => s.slice(8, 10) + '/' + s.slice(5, 7);
const epoch = (date, hhmm) => Date.parse(date + 'T' + hhmm + ':00-03:00');
const brl = v => 'R$ ' + v.toFixed(2).replace('.', ',');

function freeSlots(shop, date, barber, dur) {
  const d = new Date(date + 'T12:00:00Z'), wd = d.getUTCDay();
  const open = shop.funcionamento[wd]; if (!open) return [];
  const [ini, fim] = open.map(toMin), lunch = shop.almoco ? shop.almoco.map(toMin) : null;
  const busy = db.bookings.filter(b => b.shop === shop.phoneNumberId && b.date === date && b.barber === barber && b.status !== 'cancelado')
    .map(b => [toMin(b.time), toMin(b.time) + b.min]);
  const now = spNow(), today = ymd(now), nowMin = now.getUTCHours() * 60 + now.getUTCMinutes();
  const out = [];
  for (let t = ini; t + dur <= fim; t += shop.intervaloMin) {
    if (date === today && t <= nowMin + 30) continue;
    if (lunch && t < lunch[1] && t + dur > lunch[0]) continue;
    if (busy.some(([a, b]) => t < b && t + dur > a)) continue;
    out.push(toHH(t));
  }
  return out;
}
function openDays(shop, barber, dur) {
  const out = [], base = spNow();
  for (let i = 0; out.length < 9 && i < shop.diasParaFrente; i++) {
    const date = ymd(new Date(base.getTime() + i * 864e5));
    if (!freeSlots(shop, date, barber, dur).length) continue;
    const wd = new Date(date + 'T12:00:00Z').getUTCDay();
    out.push({ id: 'dia:' + date, title: (i === 0 ? 'Hoje' : i === 1 ? 'Amanhã' : DIAS[wd]) + ' (' + ddmm(date) + ')' });
  }
  return out;
}

// ---------- envio para o WhatsApp ----------
// celular do Brasil: o WhatsApp às vezes manda o número sem o 9 (5511 9xxxx -> 5511 xxxx); devolve o 9
const fixBR = n => (/^55\d{10}$/.test(n) && /[6-9]/.test(n[4]) ? n.slice(0, 4) + '9' + n.slice(4) : n);
async function send(shop, to, payload) {
  to = fixBR(String(to));
  const body = { messaging_product: 'whatsapp', to, ...payload };
  if (MOCK) { console.log('→', to, JSON.stringify(payload)); return; }
  const r = await fetch(`${GRAPH}/${shop.phoneNumberId}/messages`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + process.env.WA_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  });
  if (!r.ok) { const t = await r.text(); console.error('Erro ao enviar para', to, r.status, t); STATUS.ultimoErro = { quando: new Date().toISOString(), para: to, status: r.status, resposta: t.slice(0, 500) }; }
  else STATUS.enviosOk++;
}
const text = (shop, to, t) => send(shop, to, { type: 'text', text: { body: t } });
const buttons = (shop, to, t, btns) => send(shop, to, { type: 'interactive', interactive: {
  type: 'button', body: { text: t }, action: { buttons: btns.map(([id, title]) => ({ type: 'reply', reply: { id, title: title.slice(0, 20) } })) } } });
const list = (shop, to, t, btnLabel, rows) => send(shop, to, { type: 'interactive', interactive: {
  type: 'list', body: { text: t }, action: { button: btnLabel.slice(0, 20), sections: [{ title: 'Opções', rows: rows.slice(0, 10).map(r => ({ id: r.id, title: r.title.slice(0, 24), description: r.desc ? r.desc.slice(0, 72) : undefined })) }] } } });

// ---------- conversa ----------
const sessions = {};      // por cliente: { step, data, lastMsg, pausedUntil }
const MENU = [['menu:agendar', '📅 Agendar horário'], ['menu:precos', '💰 Preços'], ['menu:endereco', '📍 Endereço']];

async function menu(shop, to, hello) {
  sessions[to].step = 'menu';
  const rows = MENU.map(([id, title]) => ({ id, title }));
  if (myBookings(shop, to).length) rows.push({ id: 'meus', title: '🗓️ Meus horários', desc: 'Remarcar ou cancelar' });
  rows.push({ id: 'falar', title: '💬 Falar com a barbearia' });
  await list(shop, to, (hello ? `Olá! 👋 Bem-vindo à *${shop.nome}* 💈\n\n` : '') + 'Como posso te ajudar?', 'Ver opções', rows);
}
const myBookings = (shop, to) => db.bookings.filter(b => b.shop === shop.phoneNumberId && b.client === to && b.status === 'confirmado' && epoch(b.date, b.time) > Date.now());

async function askService(shop, to) {
  sessions[to].step = 'servico';
  await list(shop, to, '*1/4* · Qual o serviço?', 'Ver serviços', shop.servicos.map((s, i) => ({ id: 'srv:' + i, title: s.nome, desc: brl(s.preco) })));
}
async function askBarber(shop, to) {
  if (shop.barbeiros.length < 2) { sessions[to].data.barber = shop.barbeiros[0] || 'Barbearia'; return askDay(shop, to); }
  sessions[to].step = 'barbeiro';
  await list(shop, to, 'Com qual barbeiro?', 'Ver barbeiros', [...shop.barbeiros.map(b => ({ id: 'bar:' + b, title: b })), { id: 'bar:*', title: 'Tanto faz' }]);
}
async function askDay(shop, to) {
  const s = sessions[to], d = s.data, dur = shop.servicos[d.srv].min;
  let days = openDays(shop, d.barber, dur);
  if (d.barber === '*') days = openDaysAny(shop, dur);
  if (!days.length) { await text(shop, to, 'Poxa, não tenho horários livres nos próximos dias 😕 Vou avisar a barbearia para falar com você.'); return handoff(shop, to); }
  s.step = 'dia';
  await list(shop, to, '*2/4* · Qual o dia?', 'Ver dias', [...days, { id: 'voltar', title: '↩️ Voltar' }]);
}
function openDaysAny(shop, dur) {
  const seen = {}; for (const b of shop.barbeiros) for (const d of openDays(shop, b, dur)) seen[d.id] = d;
  return Object.values(seen).sort((a, b) => a.id.localeCompare(b.id)).slice(0, 9);
}
function slotsFor(shop, d) {
  const dur = shop.servicos[d.srv].min;
  if (d.barber !== '*') return freeSlots(shop, d.date, d.barber, dur).map(t => ({ t, b: d.barber }));
  const m = {}; for (const b of shop.barbeiros) for (const t of freeSlots(shop, d.date, b, dur)) m[t] = m[t] || b;
  return Object.keys(m).sort().map(t => ({ t, b: m[t] }));
}
async function askTime(shop, to) {
  const s = sessions[to], slots = slotsFor(shop, s.data);
  if (!slots.length) { await text(shop, to, 'Esse dia acabou de lotar 😕 Escolha outro.'); return askDay(shop, to); }
  s.step = 'hora';
  // a lista do WhatsApp aceita 10 linhas: com muitos horários, pergunta antes o período
  const per = s.data.periodo, P = { manha: [0, 720], tarde: [720, 1080], noite: [1080, 1440] };
  let pick = per ? slots.filter(x => toMin(x.t) >= P[per][0] && toMin(x.t) < P[per][1]) : slots;
  if (!per && slots.length > 9) {
    const opts = [['per:manha', '☀️ Manhã'], ['per:tarde', '🌤️ Tarde'], ['per:noite', '🌙 Noite']]
      .filter(([id]) => slots.some(x => toMin(x.t) >= P[id.slice(4)][0] && toMin(x.t) < P[id.slice(4)][1]));
    return buttons(shop, to, '*3/4* · Qual período você prefere?', opts);
  }
  pick = pick.slice(0, 9);
  await list(shop, to, '*3/4* · Qual o horário?', 'Ver horários', [...pick.map(x => ({ id: 'hora:' + x.t + '|' + x.b, title: x.t, desc: shop.barbeiros.length > 1 ? 'com ' + x.b : undefined })), { id: 'voltar', title: '↩️ Voltar' }]);
}
async function askName(shop, to) { sessions[to].step = 'nome'; await text(shop, to, '*4/4* · Qual o seu nome?'); }
async function summary(shop, to) {
  const d = sessions[to].data, sv = shop.servicos[d.srv], wd = DIAS[new Date(d.date + 'T12:00:00Z').getUTCDay()];
  sessions[to].step = 'resumo';
  await buttons(shop, to,
    `*Resumo de pré-agendamento*\n✅ _Cliente:_ *${d.name}*\n✅ _Preço:_ *${brl(sv.preco)}*\n\n✅ ${sv.nome}\n✅ ${wd} ${ddmm(d.date)}\n✅ ${d.time}` +
    (shop.barbeiros.length > 1 ? `\n✅ Barbeiro: ${d.slotBarber}` : '') + `\n\n_confirme abaixo caso esteja tudo correto_`,
    [['ok', '✅ Confirmar'], ['alterar', '✏️ Alterar'], ['cancelar', '❌ Cancelar']]);
}
async function confirm(shop, to) {
  const d = sessions[to].data, sv = shop.servicos[d.srv];
  if (busyNow(shop, d)) { await text(shop, to, 'Ops, alguém acabou de pegar esse horário 😕 Escolha outro.'); return askTime(shop, to); }
  if (d.reschedule) { const old = db.bookings.find(b => b.id === d.reschedule); if (old) old.status = 'cancelado'; }
  const b = { id: Date.now().toString(36), shop: shop.phoneNumberId, client: to, name: d.name, srv: sv.nome, preco: sv.preco, min: sv.min, date: d.date, time: d.time, barber: d.slotBarber, status: 'confirmado', reminded: false };
  db.bookings.push(b); save();
  const soon = epoch(b.date, b.time) - Date.now() < 22 * 3600e3;
  await text(shop, to, `✅ *Horário confirmado, ${d.name}!*\n\n✂️ ${sv.nome}\n📅 ${DIAS[new Date(b.date + 'T12:00:00Z').getUTCDay()]} ${ddmm(b.date)}\n🕘 ${b.time}\n📍 ${shop.endereco}` +
    (soon ? '\n\n🔔 Te mando um lembrete antes do horário.' : '') + '\n\nPara remarcar ou cancelar, é só mandar "oi". Te esperamos! 💈');
  if (shop.avisarBarbeiro) await text(shop, shop.avisarBarbeiro,
    `📅 *Novo horário* (${d.reschedule ? 'remarcado' : 'agendado'} pelo atendente)\n${b.name} · ${sv.nome} · ${brl(sv.preco)}\n${DIAS[new Date(b.date + 'T12:00:00Z').getUTCDay()]} ${ddmm(b.date)} às ${b.time}` + (shop.barbeiros.length > 1 ? ` · ${b.barber}` : '') + `\nWhatsApp do cliente: +${to}`);
  sessions[to] = { step: 'menu', data: {}, lastMsg: sessions[to].lastMsg };
}
const busyNow = (shop, d) => !freeSlots(shop, d.date, d.slotBarber, shop.servicos[d.srv].min).includes(d.time);

async function showMine(shop, to) {
  const mine = myBookings(shop, to);
  if (!mine.length) { await text(shop, to, 'Você não tem horários marcados.'); return menu(shop, to); }
  sessions[to].step = 'meus';
  await list(shop, to, 'Seus horários. Escolha um para remarcar ou cancelar:', 'Ver horários', mine.slice(0, 9).map(b => ({ id: 'bk:' + b.id, title: `${ddmm(b.date)} ${b.time}`, desc: b.srv + (shop.barbeiros.length > 1 ? ' · ' + b.barber : '') })));
}
async function handoff(shop, to) {
  const s = sessions[to]; s.pausedUntil = Date.now() + 2 * 3600e3; s.step = 'menu';
  await text(shop, to, 'Certo! Já avisei a barbearia, alguém vai te responder por aqui em breve. 👍');
  await text(shop, shop.avisarBarbeiro, `💬 Cliente +${to} pediu para falar com vocês. O atendente fica pausado para ele por 2 horas.`);
}

// ---------- IA para mensagem escrita (opcional) ----------
async function intent(t) {
  const low = t.toLowerCase();
  const rule = /cancel|desmarc/.test(low) ? 'meus' : /remarc|mudar.*hor/.test(low) ? 'meus' : /pre[çc]o|quanto|valor/.test(low) ? 'precos' :
    /onde|endere|localiza/.test(low) ? 'endereco' : /hor[aá]rio|marcar|agend|cortar|corte|vaga|hoje|amanh/.test(low) ? 'agendar' :
    /barbeiro|atendente|humano|pessoa|falar com/.test(low) ? 'falar' : null;
  if (rule || !process.env.ANTHROPIC_KEY) return rule || 'menu';
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-haiku-4-5', max_tokens: 5, messages: [{ role: 'user', content: `Mensagem de um cliente para uma barbearia: "${t.slice(0, 300)}"\nResponda só uma palavra: agendar, precos, endereco, meus, falar ou menu.` }] }) });
    const w = (await r.json()).content?.[0]?.text?.trim().toLowerCase() || 'menu';
    return ['agendar', 'precos', 'endereco', 'meus', 'falar'].includes(w) ? w : 'menu';
  } catch { return 'menu'; }
}

// ---------- recebe cada mensagem ----------
async function onMessage(shop, msg) {
  const to = msg.from;
  const s = sessions[to] = sessions[to] || { step: 'novo', data: {} };
  s.lastMsg = Date.now();
  if (s.pausedUntil && s.pausedUntil > Date.now()) return;          // barbeiro está respondendo
  const reply = msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id;
  const typed = msg.text?.body?.trim();

  if (s.step === 'nome' && typed) { s.data.name = typed.split(/\s+/).slice(0, 2).join(' ').slice(0, 30); return summary(shop, to); }
  if (!reply) {
    if (s.step === 'novo') return menu(shop, to, true);
    const it = await intent(typed || '');
    if (it === 'agendar') { s.data = {}; return askService(shop, to); }
    if (it === 'precos') return prices(shop, to);
    if (it === 'endereco') return address(shop, to);
    if (it === 'meus') return showMine(shop, to);
    if (it === 'falar') return handoff(shop, to);
    return menu(shop, to, true);
  }
  if (reply === 'menu:agendar') { s.data = {}; return askService(shop, to); }
  if (reply === 'menu:precos') return prices(shop, to);
  if (reply === 'menu:endereco') return address(shop, to);
  if (reply === 'meus') return showMine(shop, to);
  if (reply === 'falar') return handoff(shop, to);
  if (reply === 'voltar') return s.step === 'hora' ? askDay(shop, to) : s.step === 'dia' ? askService(shop, to) : menu(shop, to);
  if (reply.startsWith('srv:')) { s.data.srv = +reply.slice(4); return askBarber(shop, to); }
  if (reply.startsWith('bar:')) { s.data.barber = reply.slice(4); return askDay(shop, to); }
  if (reply.startsWith('dia:')) { s.data.date = reply.slice(4); s.data.periodo = null; return askTime(shop, to); }
  if (reply.startsWith('per:')) { s.data.periodo = reply.slice(4); return askTime(shop, to); }
  if (reply.startsWith('hora:')) { const [t, b] = reply.slice(5).split('|'); s.data.time = t; s.data.slotBarber = b; return s.data.name ? summary(shop, to) : askName(shop, to); }
  if (reply === 'ok') return confirm(shop, to);
  if (reply === 'alterar') { const n = s.data.name; s.data = { name: n, reschedule: s.data.reschedule }; return askService(shop, to); }
  if (reply === 'cancelar') { s.data = {}; await text(shop, to, 'Tudo bem, agendamento não realizado. Quando quiser, é só chamar! 👋'); return; }
  if (reply.startsWith('bk:')) {
    s.data = { bk: reply.slice(3) }; s.step = 'bk';
    return buttons(shop, to, 'O que você quer fazer com esse horário?', [['bk_rem', '🔁 Remarcar'], ['bk_can', '❌ Cancelar horário'], ['menu', '🏠 Menu']]);
  }
  if (reply === 'menu') return menu(shop, to);
  if (reply === 'bk_can') {
    const b = db.bookings.find(x => x.id === s.data.bk); if (b) { b.status = 'cancelado'; save(); }
    await text(shop, to, 'Horário cancelado ✅ Quando quiser marcar de novo, é só chamar!');
    if (b && shop.avisarBarbeiro) await text(shop, shop.avisarBarbeiro, `❌ *Horário cancelado* pelo cliente\n${b.name} · ${b.srv}\n${ddmm(b.date)} às ${b.time}`);
    return;
  }
  if (reply === 'bk_rem') {
    const b = db.bookings.find(x => x.id === s.data.bk);
    if (!b) return menu(shop, to);
    s.data = { name: b.name, srv: Math.max(0, shop.servicos.findIndex(x => x.nome === b.srv)), barber: shop.barbeiros.length > 1 ? b.barber : shop.barbeiros[0], reschedule: b.id };
    return askDay(shop, to);
  }
  return menu(shop, to);
}
const prices = async (shop, to) => { await text(shop, to, '💈 *Nossos preços*\n\n' + shop.servicos.map(s => `• ${s.nome} — ${brl(s.preco)}`).join('\n')); return menu(shop, to); };
const address = async (shop, to) => {
  const h = Object.entries(shop.funcionamento).map(([d, [a, b]]) => `${DIAS[d].slice(0, 3)} ${a}–${b}`).join(' · ');
  await text(shop, to, `📍 *${shop.nome}*\n${shop.endereco}\n${shop.mapa || ''}\n\n🕘 ${h}`); return menu(shop, to);
};

// ---------- lembrete: só quando sai de graça (cliente falou nas últimas 24h) ----------
setInterval(async () => {
  for (const b of db.bookings) {
    if (b.status !== 'confirmado' || b.reminded) continue;
    const left = epoch(b.date, b.time) - Date.now(), shop = shops[b.shop], s = sessions[b.client];
    if (left > 0 && left < 2 * 3600e3 && shop && s?.lastMsg && Date.now() - s.lastMsg < 23.5 * 3600e3) {
      b.reminded = true; save();
      await text(shop, b.client, `🔔 Lembrete: seu horário na *${shop.nome}* é hoje às *${b.time}* (${b.srv}). Até já! 💈\nSe não puder vir, mande "cancelar".`);
    }
  }
}, 60e3).unref();

// ---------- política de privacidade (exigida pela Meta) ----------
const PRIVACIDADE = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Política de Privacidade — Arthur Automacoes</title>
<body style="font:16px/1.6 system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#222">
<h1>Política de Privacidade</h1><p><b>Arthur Automacoes</b> — atendente de agendamento pelo WhatsApp para barbearias. Atualizada em 13/12/2026.</p>
<h2>Quais dados usamos</h2><p>Quando você conversa com o WhatsApp de uma barbearia atendida por nós, usamos seu número de WhatsApp, o nome que você informa e os dados do agendamento (serviço, dia e horário).</p>
<h2>Para que usamos</h2><p>Somente para marcar, confirmar, lembrar, remarcar ou cancelar seu horário e avisar a barbearia. Não vendemos nem compartilhamos seus dados com terceiros, além da própria barbearia e da Meta (WhatsApp), que transmite as mensagens.</p>
<h2>Por quanto tempo</h2><p>Guardamos os agendamentos pelo tempo necessário para o atendimento da barbearia. Você pode pedir a exclusão a qualquer momento.</p>
<h2>Seus direitos (LGPD)</h2><p>Você pode pedir acesso, correção ou exclusão dos seus dados pelo e-mail bugadolosinfeldt@gmail.com.</p>
</body></html>`;

// ---------- servidor do webhook ----------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && u.pathname === '/webhook') {
    const ok = u.searchParams.get('hub.verify_token') === process.env.VERIFY_TOKEN;
    res.writeHead(ok ? 200 : 403); return res.end(ok ? u.searchParams.get('hub.challenge') : 'forbidden');
  }
  if (req.method === 'POST' && u.pathname === '/webhook') {
    let body = ''; req.on('data', c => body += c);
    req.on('end', async () => {
      res.writeHead(200); res.end('ok');
      console.log('Webhook recebido:', body.slice(0, 300));
      STATUS.ultimoWebhook = { quando: new Date().toISOString(), inicio: body.slice(0, 300) };
      try {
        for (const e of JSON.parse(body).entry || []) for (const ch of e.changes || []) {
          const v = ch.value, shop = shops[v.metadata?.phone_number_id];
          for (const st of v.statuses || []) {
            console.log('Status', st.status, 'para', st.recipient_id, JSON.stringify(st.errors || ''));
            STATUS.ultimosStatus.unshift({ quando: new Date().toISOString(), para: st.recipient_id, status: st.status, erros: st.errors || null });
            STATUS.ultimosStatus.length = Math.min(STATUS.ultimosStatus.length, 6);
          }
          if (!shop) { console.log('Número da Meta sem barbearia cadastrada:', v.metadata?.phone_number_id); continue; }
          if (!shop) console.log('Número da Meta sem barbearia cadastrada:', v.metadata?.phone_number_id);
          for (const m of v.messages || []) { console.log('Mensagem de', m.from, m.type); STATUS.ultimaMensagem = { quando: new Date().toISOString(), de: m.from, tipo: m.type }; await onMessage(shop, m); }
        }
      } catch (err) { console.error(err); }
    });
    return;
  }
  if (u.pathname === '/status') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end(JSON.stringify({ ...STATUS, tokenConfigurado: !!process.env.WA_TOKEN, agora: new Date().toISOString() }, null, 2)); }
  if (u.pathname === '/privacidade') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PRIVACIDADE); }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Atendente no ar ✅');
});
if (require.main === module) server.listen(PORT, () => console.log('Atendente na porta', PORT, MOCK ? '(MOCK)' : ''));
module.exports = { onMessage, shops, db, sessions };
