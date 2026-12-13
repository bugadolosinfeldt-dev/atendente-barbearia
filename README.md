# Atendente de WhatsApp — Arthur Automacoes

Atendente que marca horário no WhatsApp da barbearia (API oficial da Meta).

## Estado (13/12/2026)
- Código pronto e testado em modo simulação: menu, 4 passos (serviço → barbeiro → dia → período/horário → nome),
  resumo de pré-agendamento, confirmar/alterar/cancelar, meus horários (remarcar/cancelar),
  falar com a barbearia (pausa o atendente 2h), aviso ao barbeiro, lembrete só quando é grátis,
  texto livre ("quanto custa a barba?") entendido por regras + IA opcional.
- Meta: app "Atendente Barbearia" (ID 1972801664162832), portfólio "Arthur Automacoes" (1338002635124079),
  número de teste +1 555 643-1881 (Phone Number ID 1419742021232235, WABA 1725904409315385).

## Falta
1. Subir o servidor num endereço https público (teste: Render grátis; produção: Hostinger Business).
2. Gerar o token na Meta e colocar em WA_TOKEN; configurar o webhook em /webhook com VERIFY_TOKEN.
3. Cadastrar o celular do Arthur como destinatário de teste (código chega no WhatsApp dele).

## Rodar
```
WA_TOKEN=... VERIFY_TOKEN=... ANTHROPIC_KEY=... node server.js
MOCK=1 node server.js   # sem enviar nada
```
Cada barbearia = um arquivo em `config/` (ver `barbearia-exemplo.json`).
