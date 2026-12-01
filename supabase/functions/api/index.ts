// =========================================================
// Controle de Atendimentos — Edge Function (Supabase)
// Substitui o Code.gs (Google Apps Script) da versão anterior.
// Mesmo contrato de API: POST { action, ...payload } → { ok, ... }
// =========================================================
// Como implantar: veja o LEIA-ME.md na raiz do projeto.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';
import nodemailer from 'npm:nodemailer@6.9.14';

// URL, chave anônima e chave de serviço já ficam disponíveis automaticamente
// como variáveis de ambiente dentro de toda Edge Function do Supabase.
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
// e-mail automático via Gmail (opcional) — veja o LEIA-ME.md pra gerar a
// "senha de app". Não precisa de domínio próprio, usa sua conta @gmail.com mesmo.
const GMAIL_USER = Deno.env.get('GMAIL_USER');
const GMAIL_APP_PASSWORD = Deno.env.get('GMAIL_APP_PASSWORD');
const gmailTransporter = (GMAIL_USER && GMAIL_APP_PASSWORD)
  ? nodemailer.createTransport({ service: 'gmail', auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD } })
  : null;
// URL pública do site — usada como link de referência nos e-mails e nas notificações push. Troque se mudar.
const URL_APP = Deno.env.get('URL_APP') || 'https://grgallan.github.io/teaatend/';
// notificações push (opcional) — veja o LEIA-ME.md pra gerar essas chaves
const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY') || '';
const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY') || '';
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT') || 'mailto:contato@example.com';
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}
// notificações nativas do app Android (opcional) — veja o LEIA-ME.md pra gerar
// a chave de conta de serviço do Firebase
const FCM_SERVICE_ACCOUNT_JSON = Deno.env.get('FCM_SERVICE_ACCOUNT_JSON') || '';
// chave usada pra cifrar a senha do TOTVS RM de cada cliente antes de
// gravar no banco (ver cifrarRmSenha/decifrarRmSenha) — qualquer texto
// serve, vira uma chave AES-256 por hash; troque só se quiser invalidar
// todas as senhas de RM já salvas (elas teriam que ser digitadas de novo)
const RM_SENHA_CIFRA_CHAVE = Deno.env.get('RM_SENHA_CIFRA_CHAVE') || '';

const db = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

function gerarId(): string {
  return 'id-' + crypto.randomUUID().slice(0, 10);
}

/* ---------- cifra da senha do TOTVS RM (AES-GCM, só com Web Crypto) ----------
   RM_SENHA_CIFRA_CHAVE nunca sai das Secrets da function — o banco só
   guarda o texto cifrado (iv + ciphertext, em base64), então um dump do
   banco sozinho não expõe senha nenhuma. */
let rmChaveAesCache: CryptoKey | null = null;
async function rmChaveAes(): Promise<CryptoKey> {
  if (rmChaveAesCache) return rmChaveAesCache;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(RM_SENHA_CIFRA_CHAVE));
  rmChaveAesCache = await crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return rmChaveAesCache;
}
async function cifrarRmSenha(senha: string): Promise<string> {
  const chave = await rmChaveAes();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cifrado = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, chave, new TextEncoder().encode(senha));
  const bytes = new Uint8Array(iv.length + cifrado.byteLength);
  bytes.set(iv, 0);
  bytes.set(new Uint8Array(cifrado), iv.length);
  return btoa(String.fromCharCode(...bytes));
}
async function decifrarRmSenha(cifradoBase64: string): Promise<string> {
  const bytes = Uint8Array.from(atob(cifradoBase64), (c) => c.charCodeAt(0));
  const iv = bytes.slice(0, 12);
  const cifrado = bytes.slice(12);
  const chave = await rmChaveAes();
  const texto = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, chave, cifrado);
  return new TextDecoder().decode(texto);
}

// data de hoje em yyyy-MM-dd — usada pra preencher a Data Final (Prevista)
// automaticamente quando um atendimento vira CONCLUÍDO sem ela já ter sido informada
function dataAtualIso(): string {
  return new Date().toISOString().slice(0, 10);
}

// tira as tags HTML do editor de texto rico (Detalhe/Solução) pra usar em
// e-mail de texto simples — sem isso, uma imagem colada aparece como um
// bloco gigante de texto (o base64 da própria imagem) em vez de sumir
function textoSimples(html: string | null | undefined, limite = 500): string {
  if (!html) return '';
  const semTags = html
    .replace(/<img[^>]*>/gi, '[imagem anexada]')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return semTags.length > limite ? semTags.slice(0, limite) + '…' : semTags;
}

function formatarDataHora(d: Date): string {
  // usa getHours()/etc, que refletem o fuso do servidor (UTC no Deno Deploy) — não o de
  // Fortaleza. Fixando o fuso aqui em vez de depender do relógio local do servidor.
  return d.toLocaleString('sv-SE', { timeZone: 'America/Fortaleza' });
}

function calcularQtd(hi: string, hf: string, inter?: string): number {
  const paraMin = (hhmm: string) => {
    const [h, m] = String(hhmm || '00:00').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  };
  let hiMin = paraMin(hi);
  let hfMin = paraMin(hf);
  if (hfMin < hiMin) hfMin += 24 * 60;
  const interMin = paraMin(inter || '00:00');
  const totalMin = Math.max(0, (hfMin - hiMin) - interMin); // nunca fica negativo, mesmo se o intervalo for maior que o próprio período
  return totalMin / 60;
}

// duração (em horas) de UMA movimentação com apuração de tempo — usa data +
// horário dos dois lados (não só horário, como o calcularQtd antigo) porque
// o período de trabalho registrado pode virar a virada do dia
function calcularQtdMovimentacao(dataInicial: string, horaInicial: string, dataFinal: string, horaFinal: string, intervaloMin?: number): number {
  const ini = new Date(`${dataInicial}T${horaInicial}:00`).getTime();
  const fim = new Date(`${dataFinal}T${horaFinal}:00`).getTime();
  const totalMin = Math.max(0, (fim - ini) / 60000 - (Number(intervaloMin) || 0));
  return totalMin / 60;
}

// true se os dois períodos (cada um com data+horário inicial/final) se
// cruzam em algum ponto — usado pra impedir duas movimentações do mesmo
// atendimento cobrindo o mesmo intervalo de tempo
function periodosSeSobrepoem(aIni: string, aFim: string, bIni: string, bFim: string): boolean {
  return new Date(aIni).getTime() < new Date(bFim).getTime() && new Date(bIni).getTime() < new Date(aFim).getTime();
}

// procura, entre as movimentações de TODOS os atendimentos do mesmo cliente
// (não só deste atendimento — o mesmo cliente não pode ter duas
// movimentações cobrindo o mesmo período, esteja isso num chamado ou em
// vários), uma que sobreponha o período informado — ignorarId serve pra uma
// movimentação não "colidir consigo mesma" ao ser editada
async function acharMovimentacaoSobreposta(atendimentoId: string, dataInicial: string, horaInicial: string, dataFinal: string, horaFinal: string, ignorarId?: string) {
  const { data: atendimentoAtual } = await db.from('atendimentos').select('cliente').eq('id', atendimentoId).maybeSingle();
  if (!atendimentoAtual) return null;
  const { data: atendimentosMesmoCliente } = await db.from('atendimentos').select('id').eq('cliente', atendimentoAtual.cliente);
  const idsAtendimentos = (atendimentosMesmoCliente || []).map((a: any) => a.id);
  if (idsAtendimentos.length === 0) return null;

  const { data: movs } = await db.from('movimentacoes')
    .select('id,autor_nome,atendimento_id,data_inicial,hora_inicial,data_final,hora_final')
    .in('atendimento_id', idsAtendimentos);
  const novaIni = `${dataInicial}T${horaInicial}:00`, novaFim = `${dataFinal}T${horaFinal}:00`;
  for (const m of (movs || [])) {
    if (ignorarId && m.id === ignorarId) continue;
    if (!m.data_inicial || !m.hora_inicial || !m.data_final || !m.hora_final) continue;
    const ini = `${m.data_inicial}T${m.hora_inicial}:00`, fim = `${m.data_final}T${m.hora_final}:00`;
    if (periodosSeSobrepoem(novaIni, novaFim, ini, fim)) return m;
  }
  return null;
}

// soma as horas de todas as movimentações do atendimento que já têm
// Data/Horário Inicial e Final preenchidos — retorna null se nenhuma tiver
// (nesse caso o chamador deve continuar usando o cálculo antigo, baseado
// nos campos hi/inter/hf do próprio atendimento)
async function qtdApartirDeMovimentacoes(atendimentoId: string): Promise<number | null> {
  const { data: movs } = await db.from('movimentacoes')
    .select('data_inicial,hora_inicial,data_final,hora_final,intervalo_min')
    .eq('atendimento_id', atendimentoId);
  const comTempo = (movs || []).filter((m: any) => m.data_inicial && m.hora_inicial && m.data_final && m.hora_final);
  if (comTempo.length === 0) return null;
  return comTempo.reduce((s: number, m: any) => s + calcularQtdMovimentacao(m.data_inicial, m.hora_inicial, m.data_final, m.hora_final, m.intervalo_min), 0);
}

// chamado depois de criar/editar/remover uma movimentação com tempo — refaz
// a Qtd do atendimento (e o dinheiro que depende dela) a partir da soma das
// movimentações; se a que sobrou/removida era a última com tempo apurado,
// volta a calcular pelos campos antigos hi/inter/hf do atendimento
async function recalcularQtdAtendimento(atendimentoId: string) {
  const { data: at } = await db.from('atendimentos').select('vha,vhr,hi,hf,inter').eq('id', atendimentoId).maybeSingle();
  if (!at) return;
  const qtdMov = await qtdApartirDeMovimentacoes(atendimentoId);
  const qtd = qtdMov !== null ? qtdMov : calcularQtd(at.hi, at.hf, at.inter);
  const vha = Number(at.vha) || 0, vhr = Number(at.vhr) || 0;
  await db.from('atendimentos').update({ qtd, total_ananda: qtd * vha, total_real: qtd * vhr }).eq('id', atendimentoId);
}

// conta ADMIN sempre tem acesso total; conta ATENDENTE marcada com o flag
// "eh_administrador" (Cadastros → Atendentes) passa a ter os mesmos
// privilégios de administrador do sistema, sem deixar de ser atendente
// (continua podendo ser escolhida como atendente nos chamados)
function ehAdminEfetivo(conta: any): boolean {
  return !!conta && (conta.perfil === 'ADMIN' || (conta.perfil === 'ATENDENTE' && !!conta.eh_administrador));
}

/* ---------- conversores linha (snake_case do banco) -> objeto da API (camelCase) ---------- */
function contaParaApi(c: any, comSenha = false, perfisAcessoIds: string[] = [], empresaIds: string[] = [], painelIds: string[] = []) {
  const base: any = { id: c.id, nome: c.nome, login: c.login, perfil: c.perfil, clienteId: c.cliente_id, email: c.email || '', telefone: c.telefone || '', adminCliente: c.admin_cliente || false, ehAdministrador: c.eh_administrador || false, perfisAcessoIds, empresaIds, painelIds };
  if (comSenha) base.senha = c.senha;
  return base;
}

// menus válidos pra Perfis de Acesso — precisa bater EXATAMENTE com as chaves
// que o MENUS_PERFIL_ACESSO do app.js produz (uma por item + "menu.submenu"
// pra cada submenu) — uma chave faltando aqui faz acaoSalvarPerfilAcesso
// descartar silenciosamente a permissão daquele menu ao salvar, mesmo que o
// front mande ela certinha no payload
const MENUS_PERFIL_ACESSO = [
  'atendimentos', 'resumo',
  'dashboard', 'dashboard.geral', 'dashboard.operacional', 'dashboard.comparativo',
  'cronograma',
  'construtor_relatorios', 'relatorios',
  'financeiro', 'financeiro.lancar', 'financeiro.importar', 'financeiro.lista', 'financeiro.resumo',
  'agenda', 'agenda.novo', 'agenda.calendario',
  'atividades', 'orcamentos', 'projetos',
  'videos', 'videos.novo', 'videos.lista',
  'cadastros', 'cadastros.atendentes', 'cadastros.clientes', 'cadastros.tipos', 'cadastros.segmentos', 'cadastros.modulos',
  'cadastros.submodulos', 'cadastros.status', 'cadastros.valores', 'cadastros.usuarios', 'cadastros.categoriasfinanceiras',
  'cadastros.perfisacesso', 'cadastros.empresas',
  'cadastros.tabelasrm', 'cadastros.camposrm', 'cadastros.relacionamentosrm', 'cadastros.tabelasauxrm',
  'utilitarios', 'utilitarios.esocial', 'utilitarios.tomticket', 'utilitarios.sqlrm', 'utilitarios.painelrecebiveis',
  'relatoriosgerenciaisrm', 'relatoriosgerenciaisrm.cadastro', 'relatoriosgerenciaisrm.paineis', 'relatoriosgerenciaisrm.painelrecebiveis',
  'movimentos', 'movimentos.parametros', 'movimentos.movimentacoes',
];

function permissaoVaziaPorMenu() {
  const obj: Record<string, any> = {};
  for (const m of MENUS_PERFIL_ACESSO) obj[m] = { visualizar: false, editar: false, excluir: false, inserir: false };
  return obj;
}
function valorParaApi(v: any) {
  return { id: v.id, atendenteId: v.atendente_id, clienteId: v.cliente_id, tipoId: v.tipo_id, real: v.real, ananda: v.ananda, valorSegundoAtend: v.valor_segundo_atend || 0 };
}
function atendimentoParaApi(a: any) {
  return {
    id: a.id, data: a.data, mes: a.mes, cliente: a.cliente, usuario: a.usuario, tipo: a.tipo,
    segmento: a.segmento || '', modulo: a.modulo, submodulo: a.submodulo, atendente: a.atendente, assunto: a.assunto || '', detalhe: a.detalhe,
    hi: a.hi, inter: a.inter, hf: a.hf, qtd: a.qtd, vha: a.vha, totalAnanda: a.total_ananda,
    vhr: a.vhr, totalReal: a.total_real, status: a.status, anexoUrl: a.anexo_url, anexoNome: a.anexo_nome,
    solucao: a.solucao || '', dataPrevista: a.data_prevista || '',
    atendente2: a.atendente2 || '', horasAtendente2: a.horas_atendente2 || 0,
    vha2: a.vha2 || 0, totalAnanda2: a.total_ananda2 || 0,
    emValidacaoDesde: a.em_validacao_desde || '',
  };
}
function mensagemParaApi(m: any) {
  return { id: m.id, atendimentoId: m.atendimento_id, autorNome: m.autor_nome, autorPerfil: m.autor_perfil, texto: m.texto, dataHora: formatarDataHora(new Date(m.data_hora)) };
}
function historicoParaApi(h: any) {
  return { id: h.id, atendimentoId: h.atendimento_id, descricao: h.descricao, dataHora: formatarDataHora(new Date(h.data_hora)) };
}
function simplesParaApi(x: any) {
  return { id: x.id, nome: x.nome };
}
// módulo/rotina (submódulo) agora ligados numa taxonomia de 3 níveis —
// Segmento > Módulo > Rotina — pra alimentar os selects em cascata do
// formulário de atendimento e das telas de Cadastros
function moduloParaApi(m: any) {
  return { id: m.id, nome: m.nome, segmentoId: m.segmento_id || '' };
}
function submoduloParaApi(s: any) {
  return { id: s.id, nome: s.nome, moduloId: s.modulo_id || '' };
}
// "tipo" diferencia cliente de fornecedor no mesmo cadastro (CLIENTE,
// FORNECEDOR ou AMBOS) — cadastro antigo, sem essa coluna quando foi
// criado, sempre volta CLIENTE (comportamento de antes de existir fornecedor)
function clienteParaApi(c: any) {
  return {
    id: c.id, nome: c.nome, cnpj: c.cnpj || '', nomeFantasia: c.nome_fantasia || '', endereco: c.endereco || '', logoUrl: c.logo_url || '', empresaId: c.empresa_id || '', metaMensal: c.meta_mensal || 0, tipo: c.tipo || 'CLIENTE',
    // a senha em si NUNCA volta pro front (nem cifrada) — só se já tem uma
    // salva, pra tela decidir o texto do placeholder do campo
    rmUrl: c.rm_url || '', rmUsuario: c.rm_usuario || '', temSenhaRm: !!c.rm_senha_cifrada,
  };
}
function rmRelatorioGerencialParaApi(r: any) {
  return { id: r.id, slug: r.slug || '', nome: r.nome, codigoSentenca: r.codigo_sentenca, coligada: r.coligada || '1', sistema: r.sistema || 'G', parametros: r.parametros || '', empresaId: r.empresa_id || '', clienteId: r.cliente_id || '' };
}
function rmPainelParaApi(p: any) {
  return { id: p.id, slug: p.slug, nome: p.nome, tipo: p.tipo || 'generico', consultas: p.consultas || [], setorId: p.setor_id || '' };
}
// senha NUNCA volta pro front (nem cifrada) — só "temSenha", pra tela
// decidir o texto do placeholder, igual já faz clienteParaApi com a senha RM
function rmTipoMovimentoParaApi(r: any) {
  return {
    id: r.id, clienteId: r.cliente_id || '', nome: r.nome, codtmvDestino: r.codtmv_destino || '',
    usuario: r.usuario || '', temSenha: !!r.senha_cifrada, jsonTemplate: r.json_template || '',
    itensArrayKeys: r.itens_array_keys || '', dataServerName: r.data_server_name || '',
    xmlRaiz: r.xml_raiz || '', contextoSoap: r.contexto_soap || '',
    buscasRm: r.buscas_rm || '', statusDataServerName: r.status_data_server_name || '',
    consultasSql: r.consultas_sql || '', layoutImpressao: r.layout_impressao || '',
    colunasProdutos: r.colunas_produtos || '', gruposProdutos: r.grupos_produtos || '',
  };
}
function rmMovimentacaoParaApi(r: any) {
  return {
    id: r.id, tipoMovimentoId: r.tipo_movimento_id, valoresHeader: r.valores_header || {}, itens: r.itens || [],
    status: r.status || 'rascunho', respostaRm: r.resposta_rm || '', corpoEnviado: r.corpo_enviado || null,
    criadoEm: r.criado_em, enviadoEm: r.enviado_em || null,
    rmColigada: r.rm_coligada || '', rmIdmov: r.rm_idmov || '',
    criadoPor: r.criado_por || '',
  };
}
function setorParaApi(s: any) {
  return { id: s.id, nome: s.nome, clienteId: s.cliente_id };
}
function categoriaFinanceiraParaApi(c: any) {
  return { id: c.id, nome: c.nome, tipo: c.tipo || 'DESPESA', empresaId: c.empresa_id || '' };
}
function empresaParaApi(e: any) {
  return {
    id: e.id, nome: e.nome, nomeFantasia: e.nome_fantasia || '', cnpj: e.cnpj || '',
    endereco: e.endereco || '', telefone: e.telefone || '', email: e.email || '', cidade: e.cidade || '',
    cnae: e.cnae || '', inscricaoMunicipal: e.inscricao_municipal || '', inscricaoEstadual: e.inscricao_estadual || '',
    logoUrl: e.logo_url || '', padrao: !!e.padrao,
    horasValidacaoAutomatica: e.horas_validacao_automatica || 48,
  };
}

/* ---------- roteador ---------- */
async function rotear(req: any): Promise<any> {
  switch (req.action) {
    case 'login': return acaoLogin(req);
    case 'dados': return acaoDados(req);
    case 'salvarAtendimento': return acaoSalvarAtendimento(req);
    case 'excluirAtendimento': return acaoExcluirAtendimento(req);
    case 'aprovarValidacao': return acaoAprovarValidacao(req);
    case 'rejeitarValidacao': return acaoRejeitarValidacao(req);
    case 'addAtendente': return acaoAddConta(req, 'ATENDENTE');
    case 'addUsuario': return acaoAddConta(req, 'USUARIO');
    case 'atualizarConta': return acaoAtualizarConta(req);
    case 'alterarMinhaSenha': return acaoAlterarMinhaSenha(req);
    case 'salvarInscricaoPush': return acaoSalvarInscricaoPush(req);
    case 'removerInscricaoPush': return acaoRemoverInscricaoPush(req);
    case 'salvarTokenFcm': return acaoSalvarTokenFcm(req);
    case 'removerTokenFcm': return acaoRemoverTokenFcm(req);
    case 'listarRelatoriosSalvos': return acaoListarRelatoriosSalvos(req);
    case 'salvarRelatorio': return acaoSalvarRelatorio(req);
    case 'removerRelatorio': return acaoRemoverRelatorio(req);
    case 'listarLancamentos': return acaoListarLancamentos(req);
    case 'criarLancamento': return acaoCriarLancamento(req);
    case 'duplicarLancamento': return acaoDuplicarLancamento(req);
    case 'atualizarLancamento': return acaoAtualizarLancamento(req);
    case 'baixarLancamento': return acaoBaixarLancamento(req);
    case 'baixarLancamentosEmMassa': return acaoBaixarLancamentosEmMassa(req);
    case 'cancelarLancamento': return acaoCancelarLancamento(req);
    case 'removerLancamento': return acaoRemoverLancamento(req);
    case 'importarNotaFiscal': return acaoImportarNotaFiscal(req);
    case 'listarNotasImportadas': return acaoListarNotasImportadas(req);
    case 'removerNotaImportada': return acaoRemoverNotaImportada(req);
    case 'vincularNotaLancamento': return acaoVincularNotaLancamento(req);
    case 'listarAgendamentos': return acaoListarAgendamentos(req);
    case 'criarAgendamento': return acaoCriarAgendamento(req);
    case 'atualizarAgendamento': return acaoAtualizarAgendamento(req);
    case 'removerAgendamento': return acaoRemoverAgendamento(req);
    case 'listarAtividades': return acaoListarAtividades(req);
    case 'criarAtividade': return acaoCriarAtividade(req);
    case 'atualizarAtividade': return acaoAtualizarAtividade(req);
    case 'alternarConclusaoAtividade': return acaoAlternarConclusaoAtividade(req);
    case 'removerAtividade': return acaoRemoverAtividade(req);
    case 'removerSerieAtividade': return acaoRemoverSerieAtividade(req);
    case 'listarAnexosAtividade': return acaoListarAnexosAtividade(req);
    case 'adicionarAnexoAtividade': return acaoAdicionarAnexoAtividade(req);
    case 'removerAnexoAtividade': return acaoRemoverAnexoAtividade(req);
    case 'listarProjetos': return acaoListarProjetos(req);
    case 'obterProjeto': return acaoObterProjeto(req);
    case 'criarProjeto': return acaoCriarProjeto(req);
    case 'atualizarProjeto': return acaoAtualizarProjeto(req);
    case 'removerProjeto': return acaoRemoverProjeto(req);
    case 'vincularAtendimentoProjeto': return acaoVincularAtendimentoProjeto(req);
    case 'desvincularAtendimentoProjeto': return acaoDesvincularAtendimentoProjeto(req);
    case 'criarTarefa': return acaoCriarTarefa(req);
    case 'atualizarTarefa': return acaoAtualizarTarefa(req);
    case 'removerTarefa': return acaoRemoverTarefa(req);
    case 'criarRecursoProjeto': return acaoCriarRecursoProjeto(req);
    case 'atualizarRecursoProjeto': return acaoAtualizarRecursoProjeto(req);
    case 'removerRecursoProjeto': return acaoRemoverRecursoProjeto(req);
    case 'vincularAtendimentoTarefa': return acaoVincularAtendimentoTarefa(req);
    case 'desvincularAtendimentoTarefa': return acaoDesvincularAtendimentoTarefa(req);
    case 'listarAnexosProjeto': return acaoListarAnexosProjeto(req);
    case 'adicionarAnexoProjeto': return acaoAdicionarAnexoProjeto(req);
    case 'removerAnexoProjeto': return acaoRemoverAnexoProjeto(req);
    case 'listarAnexosTarefa': return acaoListarAnexosTarefa(req);
    case 'adicionarAnexoTarefa': return acaoAdicionarAnexoTarefa(req);
    case 'removerAnexoTarefa': return acaoRemoverAnexoTarefa(req);
    case 'listarAtualizacoesTarefa': return acaoListarAtualizacoesTarefa(req);
    case 'criarAtualizacaoTarefa': return acaoCriarAtualizacaoTarefa(req);
    case 'listarOrcamentos': return acaoListarOrcamentos(req);
    case 'obterOrcamento': return acaoObterOrcamento(req);
    case 'salvarOrcamento': return acaoSalvarOrcamento(req);
    case 'removerOrcamento': return acaoRemoverOrcamento(req);
    case 'listarAnexosOrcamento': return acaoListarAnexosOrcamento(req);
    case 'adicionarAnexoOrcamento': return acaoAdicionarAnexoOrcamento(req);
    case 'removerAnexoOrcamento': return acaoRemoverAnexoOrcamento(req);
    case 'removerConta': return acaoRemoverConta(req);
    case 'addCliente': return acaoAddCliente(req);
    case 'atualizarCliente': return acaoAtualizarCliente(req);
    case 'removerCliente': return acaoRemoverCliente(req);
    case 'addRmRelatorioGerencial': return acaoAddRmRelatorioGerencial(req);
    case 'atualizarRmRelatorioGerencial': return acaoAtualizarRmRelatorioGerencial(req);
    case 'removerRmRelatorioGerencial': return acaoRemoverRmRelatorioGerencial(req);
    case 'addRmTipoMovimento': return acaoAddRmTipoMovimento(req);
    case 'atualizarRmTipoMovimento': return acaoAtualizarRmTipoMovimento(req);
    case 'removerRmTipoMovimento': return acaoRemoverRmTipoMovimento(req);
    case 'addRmMovimentacao': return acaoAddRmMovimentacao(req);
    case 'atualizarRmMovimentacao': return acaoAtualizarRmMovimentacao(req);
    case 'removerRmMovimentacao': return acaoRemoverRmMovimentacao(req);
    case 'enviarRmMovimentacao': return acaoEnviarRmMovimentacao(req);
    case 'consultarStatusRmMovimentacao': return acaoConsultarStatusRmMovimentacao(req);
    case 'buscarRmLista': return acaoBuscarRmLista(req);
    case 'buscarConsultaSqlLista': return acaoBuscarConsultaSqlLista(req);
    case 'executarRmRelatorioGerencial': return acaoExecutarRmRelatorioGerencial(req);
    case 'salvarRmPainelLayout': return acaoSalvarRmPainelLayout(req);
    case 'addRmPainel': return acaoAddRmPainel(req);
    case 'atualizarRmPainel': return acaoAtualizarRmPainel(req);
    case 'removerRmPainel': return acaoRemoverRmPainel(req);
    case 'addSetor': return acaoAddSetor(req);
    case 'removerSetor': return acaoRemoverSetor(req);
    case 'addCategoriaFinanceira': return acaoAddCategoriaFinanceira(req);
    case 'atualizarCategoriaFinanceira': return acaoAtualizarCategoriaFinanceira(req);
    case 'removerCategoriaFinanceira': return acaoRemoverCategoriaFinanceira(req);
    case 'addTipo': return acaoAddSimples('tipos', 'cadastros.tipos', req);
    case 'removerTipo': return acaoRemoverTipo(req);
    case 'addSegmento': return acaoAddSimples('segmentos', 'cadastros.segmentos', req);
    case 'removerSegmento': return acaoRemoverSimples('segmentos', 'cadastros.segmentos', req);
    case 'addModulo': return acaoAddModulo(req);
    case 'atualizarModulo': return acaoAtualizarModulo(req);
    case 'removerModulo': return acaoRemoverSimples('modulos', 'cadastros.modulos', req);
    case 'addSubModulo': return acaoAddSubModulo(req);
    case 'atualizarSubModulo': return acaoAtualizarSubModulo(req);
    case 'removerSubModulo': return acaoRemoverSimples('submodulos', 'cadastros.submodulos', req);
    case 'addStatus': return acaoAddSimples('status_list', 'cadastros.status', req);
    case 'removerStatus': return acaoRemoverSimples('status_list', 'cadastros.status', req);
    case 'reordenarStatus': return acaoReordenarStatus(req);
    case 'salvarValor': return acaoSalvarValor(req);
    case 'removerValor': return acaoRemoverSimples('valores', 'cadastros.valores', req);
    case 'recalcularValores': return acaoRecalcularValores(req);
    case 'listarMensagens': return acaoListarMensagens(req);
    case 'enviarMensagem': return acaoEnviarMensagem(req);
    case 'listarHistorico': return acaoListarHistorico(req);
    case 'listarVinculados': return acaoListarVinculados(req);
    case 'adicionarVinculo': return acaoAdicionarVinculo(req);
    case 'removerVinculo': return acaoRemoverVinculo(req);
    case 'alterarStatusEmMassa': return acaoAlterarStatusEmMassa(req);
    case 'uploadImagem': return acaoUploadImagem(req);
    case 'listarAnexos': return acaoListarAnexos(req);
    case 'adicionarAnexo': return acaoAdicionarAnexo(req);
    case 'removerAnexo': return acaoRemoverAnexo(req);
    case 'listarMovimentacoes': return acaoListarMovimentacoes(req);
    case 'listarMovimentacoesEmLote': return acaoListarMovimentacoesEmLote(req);
    case 'criarMovimentacao': return acaoCriarMovimentacao(req);
    case 'atualizarMovimentacao': return acaoAtualizarMovimentacao(req);
    case 'removerMovimentacao': return acaoRemoverMovimentacao(req);
    case 'listarVideos': return acaoListarVideos(req);
    case 'criarVideo': return acaoCriarVideo(req);
    case 'atualizarVideo': return acaoAtualizarVideo(req);
    case 'removerVideo': return acaoRemoverVideo(req);
    case 'registrarVisualizacaoVideo': return acaoRegistrarVisualizacaoVideo(req);
    case 'listarComentariosVideo': return acaoListarComentariosVideo(req);
    case 'criarComentarioVideo': return acaoCriarComentarioVideo(req);
    case 'removerComentarioVideo': return acaoRemoverComentarioVideo(req);
    case 'listarVideosDoAtendimento': return acaoListarVideosDoAtendimento(req);
    case 'vincularVideoAtendimento': return acaoVincularVideoAtendimento(req);
    case 'desvincularVideoAtendimento': return acaoDesvincularVideoAtendimento(req);
    case 'listarPerfisAcesso': return acaoListarPerfisAcesso(req);
    case 'salvarPerfilAcesso': return acaoSalvarPerfilAcesso(req);
    case 'removerPerfilAcesso': return acaoRemoverPerfilAcesso(req);
    case 'vincularPerfisConta': return acaoVincularPerfisConta(req);
    case 'vincularPaineisConta': return acaoVincularPaineisConta(req);
    case 'empresaPadrao': return acaoEmpresaPadrao(req);
    case 'minhasEmpresas': return acaoMinhasEmpresas(req);
    case 'salvarEmpresa': return acaoSalvarEmpresa(req);
    case 'removerEmpresa': return acaoRemoverEmpresa(req);
    case 'vincularEmpresasConta': return acaoVincularEmpresasConta(req);
    case 'removerTomticketErro': return acaoRemoverTomticketErro(req);
    case 'salvarConfigTomticket': return acaoSalvarConfigTomticket(req);
    case 'rmListarTabelas': return acaoRmListarTabelas(req);
    case 'rmAddTabela': return acaoRmAddTabela(req);
    case 'rmAtualizarTabela': return acaoRmAtualizarTabela(req);
    case 'rmRemoverTabela': return acaoRmRemoverTabela(req);
    case 'rmImportarDicionarioLote': return acaoRmImportarDicionarioLote(req);
    case 'rmListarCampos': return acaoRmListarCampos(req);
    case 'rmAddCampo': return acaoRmAddCampo(req);
    case 'rmAtualizarCampo': return acaoRmAtualizarCampo(req);
    case 'rmRemoverCampo': return acaoRmRemoverCampo(req);
    case 'rmListarRelacionamentos': return acaoRmListarRelacionamentos(req);
    case 'rmListarRelacionamentosDe': return acaoRmListarRelacionamentosDe(req);
    case 'rmAddRelacionamento': return acaoRmAddRelacionamento(req);
    case 'rmAtualizarRelacionamento': return acaoRmAtualizarRelacionamento(req);
    case 'rmRemoverRelacionamento': return acaoRmRemoverRelacionamento(req);
    case 'rmImportarRelacionamentosLote': return acaoRmImportarRelacionamentosLote(req);
    case 'rmListarTabelasAuxiliares': return acaoRmListarTabelasAuxiliares(req);
    case 'rmMarcarAuxiliar': return acaoRmMarcarAuxiliar(req);
    case 'rmListarConsultasSalvas': return acaoRmListarConsultasSalvas(req);
    case 'rmSalvarConsulta': return acaoRmSalvarConsulta(req);
    case 'rmRemoverConsulta': return acaoRmRemoverConsulta(req);
    // versões públicas (sem login) — usadas só pela página separada
    // gerador-sql-rm.html; nunca leem/gravam nada fora das tabelas rm_*
    case 'rmPublicoListarTabelas': return acaoRmPublicoListarTabelas(req);
    case 'rmPublicoListarCampos': return acaoRmPublicoListarCampos(req);
    case 'rmPublicoListarRelacionamentosDe': return acaoRmPublicoListarRelacionamentosDe(req);
    default: return { erro: 'ação desconhecida: ' + req.action };
  }
}

/* ---------- login / dados ---------- */
// ADMIN "de verdade" sempre vê todas as empresas (mesmo bypass que ele já
// tem em qualquer outra permissão); ATENDENTE só as que foram vinculadas a
// ele em Cadastros → Atendentes; USUARIO fica preso à empresa do próprio
// cliente dele, sem escolha nenhuma. Usado no login e na troca de empresa
// dentro do app (mesma conta, sem precisar digitar a senha de novo).
async function resolverEmpresasDaConta(contaRow: any): Promise<{ empresas?: any[]; empresa?: any }> {
  // só o ADMIN "de verdade" (perfil = ADMIN) vê todas as empresas — um
  // ATENDENTE marcado como administrador continua restrito só às empresas
  // vinculadas a ele (ehAdminEfetivo daria full-access indevido aqui)
  if (contaRow.perfil === 'ADMIN') {
    const { data: todasEmpresas } = await db.from('empresas').select('*').order('nome');
    return { empresas: (todasEmpresas || []).map(empresaParaApi) };
  }
  if (contaRow.perfil === 'ATENDENTE') {
    const { data: vinculosEmpresa } = await db.from('conta_empresas').select('empresa_id').eq('conta_id', contaRow.id);
    const ids = (vinculosEmpresa || []).map((v: any) => v.empresa_id);
    const { data: empresasLigadas } = ids.length
      ? await db.from('empresas').select('*').in('id', ids).order('nome')
      : { data: [] as any[] };
    return { empresas: (empresasLigadas || []).map(empresaParaApi) };
  }
  if (contaRow.cliente_id) {
    const { data: clienteConta } = await db.from('clientes').select('empresa_id').eq('id', contaRow.cliente_id).maybeSingle();
    if (clienteConta && clienteConta.empresa_id) {
      const { data: empresaUsuario } = await db.from('empresas').select('*').eq('id', clienteConta.empresa_id).maybeSingle();
      if (empresaUsuario) return { empresa: empresaParaApi(empresaUsuario) };
    }
  }
  return {};
}

async function acaoLogin(req: any) {
  const login = String(req.login || '').trim().toLowerCase();
  const { data, error } = await db.from('contas').select('*').ilike('login', login).eq('senha', req.senha).maybeSingle();
  if (error || !data) return { ok: false, erro: 'Usuário ou senha inválidos.' };
  const { data: vinculos } = await db.from('conta_perfis_acesso').select('perfil_id').eq('conta_id', data.id);
  const { data: vinculosPaineis } = await db.from('conta_paineis').select('painel_id').eq('conta_id', data.id);
  const conta = contaParaApi(data, false, (vinculos || []).map((v: any) => v.perfil_id), [], (vinculosPaineis || []).map((v: any) => v.painel_id));
  const resultadoEmpresas = await resolverEmpresasDaConta(data);
  return { ok: true, conta, ...resultadoEmpresas };
}

// re-resolve as empresas disponíveis pra conta já logada, sem pedir senha
// de novo — usado pelo botão "trocar empresa" dentro do app (só faz
// sentido pra ADMIN/ATENDENTE, que podem estar em mais de uma)
async function acaoMinhasEmpresas(req: any) {
  const { data } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!data) return { ok: false, erro: 'Conta não encontrada.' };
  const resultadoEmpresas = await resolverEmpresasDaConta(data);
  return { ok: true, ...resultadoEmpresas };
}

// empresa exibida na tela de login, antes de qualquer autenticação — só
// nome e logo, informação pública mesmo (aparece pra qualquer visitante)
async function acaoEmpresaPadrao(_req: any) {
  const { data } = await db.from('empresas').select('*').eq('padrao', true).limit(1).maybeSingle();
  return { ok: true, empresa: data ? empresaParaApi(data) : null };
}

// status que ainda precisam de atenção — um atendimento nesses status
// NUNCA pode sumir da Lista/Kanban só por ser antigo (ver req.atendimentosDesde
// logo abaixo), mesma regra/mesmos nomes do STATUS_SEMPRE_VISIVEL do front
// (app.js, itensAtendimentosFiltrados)
const STATUS_SEMPRE_VISIVEL = ['PENDENTE', 'EM ANDAMENTO', 'EM VALIDAÇÃO', 'NÃO VALIDADO'];

async function acaoDados(req: any) {
  const contaId = req.contaId;
  const empresaId = req.empresaId || null;
  // atendimentos é de longe o payload mais pesado desta ação (histórico
  // inteiro de chamados, sem paginação) — a maioria das 30+ telas de
  // cadastro (Tipos, Segmentos, Clientes, Status, etc.) chama acaoDados()
  // só pra atualizar contas/clientes/tipos/etc. depois de salvar algo que
  // não tem nada a ver com atendimentos, então reenviar esse histórico
  // de novo a cada clique era o maior consumidor de Egress do projeto.
  // Default true preserva o comportamento de sempre pra quem não manda o
  // parâmetro (nenhum chamador existente quebra).
  const comAtendimentos = req.comAtendimentos !== false;
  let clientesQuery = db.from('clientes').select('*').order('nome');
  if (empresaId) clientesQuery = clientesQuery.eq('empresa_id', empresaId);
  let categoriasFinanceirasQuery = db.from('categorias_financeiras').select('*').order('nome');
  if (empresaId) categoriasFinanceirasQuery = categoriasFinanceirasQuery.eq('empresa_id', empresaId);
  let rmRelatoriosQuery = db.from('rm_relatorios_gerenciais').select('*').order('nome');
  if (empresaId) rmRelatoriosQuery = rmRelatoriosQuery.or(`empresa_id.eq.${empresaId},empresa_id.is.null`);
  const [{ data: contas }, { data: clientes }, { data: tipos }, { data: segmentos }, { data: modulos }, { data: submodulos }, { data: statusList }, { data: perfisAcessoRaw }, { data: permissoesRaw }, { data: contaPerfisRaw }, { data: empresasRaw }, { data: contaEmpresasRaw }, { data: categoriasFinanceirasRaw }, { data: rmRelatoriosRaw }, { data: rmPainelLayoutsRaw }, { data: rmPaineisRaw }, { data: perfilPaineisRaw }, { data: contaPaineisRaw }, { data: setoresRaw }, { data: rmTiposMovimentoRaw }, { data: rmMovimentacoesRaw }] = await Promise.all([
    db.from('contas').select('*'),
    clientesQuery,
    db.from('tipos').select('*').order('nome'),
    db.from('segmentos').select('*').order('nome'),
    db.from('modulos').select('*').order('nome'),
    db.from('submodulos').select('*').order('nome'),
    db.from('status_list').select('*').order('ordem').order('nome'),
    db.from('perfis_acesso').select('*').order('nome'),
    db.from('perfil_acesso_permissoes').select('*'),
    db.from('conta_perfis_acesso').select('*'),
    db.from('empresas').select('*').order('nome'),
    db.from('conta_empresas').select('*'),
    categoriasFinanceirasQuery,
    rmRelatoriosQuery,
    db.from('rm_painel_layouts').select('*'),
    db.from('rm_paineis').select('*').order('nome'),
    db.from('perfil_acesso_paineis').select('*'),
    db.from('conta_paineis').select('*'),
    db.from('setores').select('*').order('nome'),
    db.from('rm_tipos_movimento').select('*').order('nome'),
    db.from('rm_movimentacoes').select('*').order('criado_em', { ascending: false }),
  ]);
  const empresaIdsPorConta: Record<string, string[]> = {};
  (contaEmpresasRaw || []).forEach((v: any) => {
    if (!empresaIdsPorConta[v.conta_id]) empresaIdsPorConta[v.conta_id] = [];
    empresaIdsPorConta[v.conta_id].push(v.empresa_id);
  });
  const painelIdsPorPerfil: Record<string, string[]> = {};
  (perfilPaineisRaw || []).forEach((v: any) => {
    if (!painelIdsPorPerfil[v.perfil_id]) painelIdsPorPerfil[v.perfil_id] = [];
    painelIdsPorPerfil[v.perfil_id].push(v.painel_id);
  });
  const painelIdsPorConta: Record<string, string[]> = {};
  (contaPaineisRaw || []).forEach((v: any) => {
    if (!painelIdsPorConta[v.conta_id]) painelIdsPorConta[v.conta_id] = [];
    painelIdsPorConta[v.conta_id].push(v.painel_id);
  });

  const perfisAcesso = (perfisAcessoRaw || []).map((p: any) => {
    const permissoes = permissaoVaziaPorMenu();
    (permissoesRaw || []).filter((pp: any) => pp.perfil_id === p.id).forEach((pp: any) => {
      permissoes[pp.menu] = { visualizar: !!pp.visualizar, editar: !!pp.editar, excluir: !!pp.excluir, inserir: !!pp.inserir };
    });
    return { id: p.id, nome: p.nome, permissoes, painelIds: painelIdsPorPerfil[p.id] || [] };
  });
  const perfisIdsPorConta: Record<string, string[]> = {};
  (contaPerfisRaw || []).forEach((v: any) => {
    if (!perfisIdsPorConta[v.conta_id]) perfisIdsPorConta[v.conta_id] = [];
    perfisIdsPorConta[v.conta_id].push(v.perfil_id);
  });

  const contaAtual = (contas || []).find((c: any) => String(c.id) === String(contaId));
  const isAdmin = ehAdminEfetivo(contaAtual);

  // Atendentes/Usuários também ficam separados por empresa: só aparecem
  // pra quem está vinculado a ela (ATENDENTE) ou pertence a um cliente
  // dela (USUARIO) — um ADMIN "de verdade" continua vendo todo mundo,
  // já que precisa gerenciar contas de qualquer empresa
  const contasVisiveis = !empresaId ? (contas || []) : (contas || []).filter((c: any) => {
    if (c.perfil === 'ADMIN') return true;
    if (c.perfil === 'ATENDENTE') return (empresaIdsPorConta[c.id] || []).includes(empresaId);
    if (c.perfil === 'USUARIO') return (clientes || []).some((cl: any) => String(cl.id) === String(c.cliente_id));
    return true;
  });

  let valores: any[] = [];
  if (isAdmin) {
    let valoresQuery = db.from('valores').select('*');
    if (empresaId) valoresQuery = valoresQuery.eq('empresa_id', empresaId);
    const { data } = await valoresQuery;
    valores = (data || []).map(valorParaApi);
  }

  // todo o bloco de atendimentos (de longe o payload mais pesado desta
  // ação) só roda quando comAtendimentos=true — ver comentário no topo
  // desta função
  let atendimentos: any[] = [];
  let vinculos: any[] = [];
  let movimentacoesResumo: any[] = [];
  if (comAtendimentos) {
    // mesmo escopo de visibilidade (empresa + USUARIO só vê o próprio
    // cliente/os próprios) aplicado em QUALQUER consulta na tabela
    // "atendimentos" — reaproveitado pelas 2 buscas logo abaixo
    const comEscopo = (q: any) => {
      let qq = q;
      if (empresaId) qq = qq.eq('empresa_id', empresaId);
      if (contaAtual && contaAtual.perfil === 'USUARIO') {
        // usuário marcado como "administrador do cliente" vê TODOS os
        // atendimentos daquele cliente, não só os que ele mesmo abriu
        if (contaAtual.admin_cliente && contaAtual.cliente_id) {
          const clienteDoUsuario = (clientes || []).find((c: any) => String(c.id) === String(contaAtual.cliente_id));
          qq = clienteDoUsuario ? qq.eq('cliente', clienteDoUsuario.nome) : qq.eq('usuario', contaAtual.nome);
        } else {
          qq = qq.eq('usuario', contaAtual.nome);
        }
      }
      return qq;
    };
    let atendimentosRaw: any[];
    if (req.atendimentosDesde) {
      // carregamento "janela recente" (ver dataLimiteJanelaInicial no
      // front): busca os atendimentos de dentro da janela MAIS os que
      // estão fora dela mas ainda em aberto (mesmos status de
      // STATUS_SEMPRE_VISIVEL do front) — um chamado aberto nunca pode
      // sumir da Lista/Kanban só por ser antigo, senão perde o controle
      // dele; só o histórico já FECHADO fora da janela fica de fora
      const [recentes, abertosAntigos] = await Promise.all([
        comEscopo(db.from('atendimentos').select('*').order('data', { ascending: false }).gte('data', req.atendimentosDesde)),
        comEscopo(db.from('atendimentos').select('*').order('data', { ascending: false }).in('status', STATUS_SEMPRE_VISIVEL).lt('data', req.atendimentosDesde)),
      ]);
      const idsRecentes = new Set((recentes.data || []).map((a: any) => a.id));
      atendimentosRaw = [...(recentes.data || []), ...((abertosAntigos.data || []).filter((a: any) => !idsRecentes.has(a.id)))];
    } else {
      const { data } = await comEscopo(db.from('atendimentos').select('*').order('data', { ascending: false }));
      atendimentosRaw = data || [];
    }

    // vínculos entre chamados — traz tudo de uma vez (em vez de uma consulta
    // por card) pro app conseguir montar a árvore de vínculos na lista/Kanban
    // sem chamada extra nenhuma; só os que apontam pra atendimentos que essa
    // conta já pode ver (os outros ficariam "soltos", sem card correspondente)
    const idsVisiveis = new Set((atendimentosRaw || []).map((a: any) => a.id));
    const { data: vinculosRaw } = await db.from('vinculos').select('id,atendimento_a,atendimento_b');
    vinculos = (vinculosRaw || [])
      .filter((v: any) => idsVisiveis.has(v.atendimento_a) && idsVisiveis.has(v.atendimento_b))
      .map((v: any) => ({ id: v.id, atendimentoA: v.atendimento_a, atendimentoB: v.atendimento_b }));

    // bolinha de "movimentação não lida" (estilo notificação de app): compara
    // a última movimentação de cada atendimento com a última vez que ESSA
    // conta olhou as movimentações dele — sem registro de visita, ou visita
    // mais antiga que a movimentação, conta como não lida
    const vistoPorAtendimento: Record<string, string> = {};
    if (contaId && idsVisiveis.size > 0) {
      const { data: vistoRaw } = await db.from('atendimento_visto')
        .select('atendimento_id,visto_em').eq('conta_id', contaId).in('atendimento_id', [...idsVisiveis]);
      (vistoRaw || []).forEach((v: any) => { vistoPorAtendimento[v.atendimento_id] = v.visto_em; });
    }

    // anexos de cada atendimento (inicial + os adicionados depois, inclusive
    // os deixados numa movimentação) — traz tudo de uma vez, igual aos
    // vínculos acima, pro 📎 da lista/tabela e a prévia ao passar o mouse não
    // precisarem de uma chamada extra por card
    const anexosPorAtendimento: Record<string, { id: string; nome: string; url: string }[]> = {};
    if (idsVisiveis.size > 0) {
      const { data: anexosRaw } = await db.from('anexos').select('id,atendimento_id,nome,url').in('atendimento_id', [...idsVisiveis]);
      (anexosRaw || []).forEach((an: any) => {
        if (!anexosPorAtendimento[an.atendimento_id]) anexosPorAtendimento[an.atendimento_id] = [];
        anexosPorAtendimento[an.atendimento_id].push({ id: an.id, nome: an.nome, url: an.url });
      });
    }

    // resumo (só os campos de data/hora, sem texto/autor) das movimentações
    // com apontamento de horas completo (Data/Hora Inicial e Final) de cada
    // atendimento visível — usado no front pra atribuir Qtd/Total Real/Total
    // Atendente ao PERÍODO de cada relatório financeiro pela data da
    // movimentação (Data Inicial), em vez de pela data de abertura do
    // atendimento inteiro (ver calcularValoresNoPeriodo no app.js)
    if (idsVisiveis.size > 0) {
      const { data: movsRaw } = await db.from('movimentacoes')
        .select('id,atendimento_id,data_inicial,hora_inicial,data_final,hora_final,intervalo_min')
        .in('atendimento_id', [...idsVisiveis])
        .not('data_inicial', 'is', null).not('hora_inicial', 'is', null)
        .not('data_final', 'is', null).not('hora_final', 'is', null);
      movimentacoesResumo = (movsRaw || []).map((m: any) => ({
        id: m.id, atendimentoId: m.atendimento_id, dataInicial: m.data_inicial, horaInicial: m.hora_inicial,
        dataFinal: m.data_final, horaFinal: m.hora_final, intervaloMin: m.intervalo_min || 0,
      }));
    }

    atendimentos = (atendimentosRaw || []).map((a: any) => {
      const visto = vistoPorAtendimento[a.id];
      const naoLidas = !!a.ultima_movimentacao_em && (!visto || new Date(visto) < new Date(a.ultima_movimentacao_em));
      // o anexo inicial (anexo_url) já é gravado também na tabela "anexos" ao
      // criar o atendimento (ver acaoSalvarAtendimento) — só usa o anexo_url
      // aqui pros atendimentos antigos que nunca ganharam essa linha na
      // tabela, senão o mesmo arquivo aparece duplicado na prévia
      const anexosTabela = anexosPorAtendimento[a.id] || [];
      const jaTemNaTabela = a.anexo_url && anexosTabela.some((an: any) => an.url === a.anexo_url);
      const anexos = [
        ...(a.anexo_url && !jaTemNaTabela ? [{ id: 'legado-' + a.id, nome: a.anexo_nome || 'anexo', url: a.anexo_url }] : []),
        ...anexosTabela,
      ];
      return { ...atendimentoParaApi(a), naoLidas, anexos };
    });
    // Valor Real (cobrado do cliente) é do admin, e também do usuário
    // marcado como "administrador do cliente" (vê o valor cobrado do
    // próprio cliente dele, mas não o valor que o atendente ganha).
    // Valor Atendente (antes chamado "Ananda") o próprio atendente também vê —
    // é o quanto ele ganha, faz sentido pra ele acompanhar no resumo dele.
    if (contaAtual && contaAtual.perfil === 'USUARIO') {
      if (contaAtual.admin_cliente) {
        atendimentos = atendimentos.map((a: any) => ({ ...a, vha: '', totalAnanda: '', vha2: '', totalAnanda2: '' }));
      } else {
        atendimentos = atendimentos.map((a: any) => ({ ...a, vha: '', totalAnanda: '', vha2: '', totalAnanda2: '', vhr: '', totalReal: '' }));
      }
    } else if (contaAtual && contaAtual.perfil === 'ATENDENTE' && !isAdmin) {
      atendimentos = atendimentos.map((a: any) => ({ ...a, vhr: '', totalReal: '' }));
    }
  }

  let tomticketErros: any[] = [];
  let configTomticket = null;
  if (isAdmin) {
    const { data } = await db.from('tomticket_erros').select('*').order('criado_em', { ascending: false }).limit(100);
    tomticketErros = (data || []).map((e: any) => ({ id: e.id, ticketId: e.ticket_id, motivo: e.motivo, criadoEm: e.criado_em }));
    const { data: config } = await db.from('tomticket_config').select('*').eq('id', 'default').maybeSingle();
    configTomticket = config ? {
      ativo: config.ativo !== false, clientePadrao: config.cliente_padrao || '', tipoAtendimento: config.tipo_atendimento || '',
      empresaId: config.empresa_id || '',
    } : { ativo: true, clientePadrao: 'CORAL', tipoAtendimento: 'TOMTICKET', empresaId: '' };
  }

  return {
    ok: true,
    contas: contasVisiveis.map((c: any) => contaParaApi(c, false, perfisIdsPorConta[c.id] || [], empresaIdsPorConta[c.id] || [], painelIdsPorConta[c.id] || [])),
    clientes: (clientes || []).map(clienteParaApi),
    tipos: (tipos || []).map(simplesParaApi),
    segmentos: (segmentos || []).map(simplesParaApi),
    modulos: (modulos || []).map(moduloParaApi),
    submodulos: (submodulos || []).map(submoduloParaApi),
    statusList: (statusList || []).map(simplesParaApi),
    valores,
    // omite as duas chaves (em vez de mandar [] vazio) quando
    // comAtendimentos=false — o front distingue "sem nenhum atendimento" de
    // "nem buscou", e preserva o que já tinha em memória nesse caso
    ...(comAtendimentos ? { atendimentos, vinculos, movimentacoesResumo } : {}),
    perfisAcesso,
    // gerenciar a lista de empresas (criar/editar/remover) é coisa de
    // ADMIN "de verdade" — um ATENDENTE administrador não gerencia isso,
    // mesmo tendo acesso total dentro da própria empresa dele
    empresas: (contaAtual && contaAtual.perfil === 'ADMIN') ? (empresasRaw || []).map(empresaParaApi) : [],
    tomticketErros,
    configTomticket,
    categoriasFinanceiras: (categoriasFinanceirasRaw || []).map(categoriaFinanceiraParaApi),
    rmRelatoriosGerenciais: (rmRelatoriosRaw || []).map(rmRelatorioGerencialParaApi),
    rmPainelLayouts: (rmPainelLayoutsRaw || []).map((p: any) => ({ slug: p.slug, widgets: p.widgets || [], filtros: p.filtros || [], medidas: p.medidas || [] })),
    rmPaineis: (rmPaineisRaw || []).map(rmPainelParaApi),
    setores: (setoresRaw || []).map(setorParaApi),
    rmTiposMovimento: (rmTiposMovimentoRaw || []).map(rmTipoMovimentoParaApi),
    // cada um só vê as movimentações que ele mesmo criou — uma movimentação
    // sem criado_por (criada antes dessa coluna existir) fica visível pra
    // todo mundo, pra não "desaparecer" registro antigo da lista de ninguém
    rmMovimentacoes: (rmMovimentacoesRaw || [])
      .filter((m: any) => !m.criado_por || (contaAtual && m.criado_por === contaAtual.nome))
      .map(rmMovimentacaoParaApi),
  };
}

/* ---------- atendimento ---------- */
// status que representam o chamado "fechado" pelo atendente — só podem
// ser alcançados através de uma movimentação de finalização (ver
// acaoCriarMovimentacao), nunca editando o atendimento direto, senão a
// Solução fica sem rastro de qual movimentação resolveu o quê
const STATUS_FECHAMENTO = new Set(['EM VALIDAÇÃO', 'CONCLUÍDO']);

// monta UM atendimento no mesmo formato que a lista grande de acaoDados
// (mesmas chaves, mesmos campos financeiros escondidos por perfil) — usado
// pelas ações que mudam só uma linha (salvar/excluir/aprovar e rejeitar
// validação/criarMovimentacao ao finalizar/alterarStatusEmMassa), pro
// front conseguir atualizar só aquela linha localmente (patchAtendimentoLocal)
// em vez de rebuscar a tabela de atendimentos inteira de novo a cada ação —
// essa rebusca completa era de longe a maior fonte de Egress do sistema
async function atendimentoUnicoParaFrontend(id: string, contaId?: string) {
  const { data: a } = await db.from('atendimentos').select('*').eq('id', id).maybeSingle();
  if (!a) return null;
  const [{ data: conta }, { data: anexosRaw }, { data: visto }] = await Promise.all([
    contaId ? db.from('contas').select('perfil,admin_cliente,eh_administrador').eq('id', contaId).maybeSingle() : Promise.resolve({ data: null }),
    db.from('anexos').select('id,atendimento_id,nome,url').eq('atendimento_id', id),
    contaId ? db.from('atendimento_visto').select('visto_em').eq('conta_id', contaId).eq('atendimento_id', id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const naoLidas = !!a.ultima_movimentacao_em && (!visto?.visto_em || new Date(visto.visto_em) < new Date(a.ultima_movimentacao_em));
  // mesma regra de anexo legado do acaoDados — não duplica o anexo_url na
  // prévia quando ele já tem uma linha correspondente na tabela "anexos"
  const anexosTabela = (anexosRaw || []).map((an: any) => ({ id: an.id, nome: an.nome, url: an.url }));
  const jaTemNaTabela = a.anexo_url && anexosTabela.some((an: any) => an.url === a.anexo_url);
  const anexos = [
    ...(a.anexo_url && !jaTemNaTabela ? [{ id: 'legado-' + a.id, nome: a.anexo_nome || 'anexo', url: a.anexo_url }] : []),
    ...anexosTabela,
  ];
  let linha: any = { ...atendimentoParaApi(a), naoLidas, anexos };
  if (conta && conta.perfil === 'USUARIO') {
    linha = conta.admin_cliente
      ? { ...linha, vha: '', totalAnanda: '', vha2: '', totalAnanda2: '' }
      : { ...linha, vha: '', totalAnanda: '', vha2: '', totalAnanda2: '', vhr: '', totalReal: '' };
  } else if (conta && conta.perfil === 'ATENDENTE' && !ehAdminEfetivo(conta)) {
    linha = { ...linha, vhr: '', totalReal: '' };
  }
  return linha;
}

async function acaoSalvarAtendimento(req: any) {
  let clienteQuery = db.from('clientes').select('*').eq('nome', req.cliente);
  if (req.empresaId) clienteQuery = clienteQuery.eq('empresa_id', req.empresaId);
  const [rCliente, rTipo] = await Promise.all([
    clienteQuery.maybeSingle(),
    db.from('tipos').select('*').eq('nome', req.tipo).maybeSingle(),
  ]);
  const cliente = rCliente.data;
  const tipo = rTipo.data;

  let contaAtendente = null;
  let rAtendenteErro: any = null;
  if (req.atendente) {
    const rAtendente = await db.from('contas').select('*').eq('perfil', 'ATENDENTE').eq('nome', req.atendente).maybeSingle();
    contaAtendente = rAtendente.data;
    rAtendenteErro = rAtendente.error;
  }

  // segundo atendente (opcional) — mesma busca de conta acima, mas nunca
  // igual ao atendente principal (não faz sentido a mesma pessoa nos dois papéis)
  const atendente2Nome = (req.atendente2 && req.atendente2 !== req.atendente) ? req.atendente2 : '';
  let contaAtendente2 = null;
  if (atendente2Nome) {
    const rAtendente2 = await db.from('contas').select('*').eq('perfil', 'ATENDENTE').eq('nome', atendente2Nome).maybeSingle();
    contaAtendente2 = rAtendente2.data;
  }

  let real = 0, ananda = 0;
  let rValorErro: any = null;
  let valorEncontrado = null;
  if (cliente && tipo && contaAtendente) {
    // sem .maybeSingle() de propósito: se por algum motivo houver mais de uma
    // linha pra essa combinação (não deveria, mas já aconteceu — ver
    // migração de dedup no schema.sql), pega a primeira em vez de quebrar
    const rValor = await db.from('valores').select('*')
      .eq('atendente_id', contaAtendente.id).eq('cliente_id', cliente.id).eq('tipo_id', tipo.id).limit(1);
    valorEncontrado = rValor.data && rValor.data[0] ? rValor.data[0] : null;
    rValorErro = rValor.error;
    if (valorEncontrado) { real = Number(valorEncontrado.real); ananda = Number(valorEncontrado.ananda); }
  }

  // o segundo atendente ganha pela taxa "Valor 2º Atendente/h" cadastrada
  // na mesma linha de valores do atendente principal (não é uma taxa
  // própria dele, é "quanto se paga o ajudante" nessa combinação de
  // atendente principal + cliente + tipo); o valor cobrado do cliente
  // (real/vhr) continua sendo só o do atendente principal
  const ananda2 = contaAtendente2 ? Number(valorEncontrado?.valor_segundo_atend || 0) : 0;
  const horasAtendente2 = contaAtendente2 ? (Number(req.horasAtendente2) || 0) : 0;

  // diagnóstico: só loga quando tinha atendente mas não achou valor — ajuda a
  // identificar exatamente qual passo falhou, sem poluir o log em uso normal
  if (req.atendente && (real === 0 && ananda === 0)) {
    console.error('[salvarAtendimento] valor não encontrado — diagnóstico:', JSON.stringify({
      req_cliente: req.cliente, req_tipo: req.tipo, req_atendente: req.atendente,
      cliente_achado: cliente ? { id: cliente.id, nome: cliente.nome } : null,
      cliente_erro: rCliente.error,
      tipo_achado: tipo ? { id: tipo.id, nome: tipo.nome } : null,
      tipo_erro: rTipo.error,
      atendente_achado: contaAtendente ? { id: contaAtendente.id, nome: contaAtendente.nome } : null,
      atendente_erro: rAtendenteErro,
      valor_achado: valorEncontrado,
      valor_erro: rValorErro,
    }));
  }

  const ehNovo = !req.id;
  // fonte da quantidade de horas: ajuste manual do admin (maior prioridade) >
  // soma das movimentações com Data/Horário Inicial e Final preenchidos (a
  // partir do momento em que o atendimento tem ao menos uma) > os campos
  // hi/inter/hf do próprio atendimento — esses só entram pra atendimento já
  // existente, que pode ter sido criado antes desse campo existir; um
  // atendimento NOVO não tem mais tela pra editar hi/hf (o campo nem
  // aparece), então sempre começa em 0h até a primeira movimentação
  let qtd: number;
  if (req.qtdManual !== undefined && req.qtdManual !== null && req.qtdManual !== '') {
    qtd = Number(req.qtdManual); // ajuste manual (só o admin tem esse campo no formulário)
  } else if (ehNovo) {
    qtd = 0;
  } else {
    const qtdMovimentacoes = await qtdApartirDeMovimentacoes(req.id);
    qtd = qtdMovimentacoes !== null ? qtdMovimentacoes : calcularQtd(req.hi, req.hf, req.inter);
  }
  const partes = String(req.data).split('-');
  const mes = partes.length === 3 ? `${partes[1]}/${partes[0]}` : '';

  let anexoUrl = req.anexoUrlExistente || '';
  let anexoNome = req.anexoNomeExistente || '';
  if (!req.id && req.anexoBase64) {
    // anexo inicial, só existe esse fluxo na criação — depois disso os
    // anexos são geridos pela tabela "anexos" (múltiplos, via ações
    // separadas: listarAnexos/adicionarAnexo/removerAnexo)
    const salvo = await salvarAnexo(req.anexoBase64, req.anexoTipo, req.anexoNome);
    anexoUrl = salvo.url;
    anexoNome = salvo.nome;
  } else if (req.id) {
    // editando: preserva o anexo_url/anexo_nome que já estava gravado —
    // o formulário de edição não manda mais esses campos (usa a lista de
    // múltiplos anexos), então sem isso eles seriam apagados a cada save
    const { data: existenteAnexo } = await db.from('atendimentos').select('anexo_url,anexo_nome').eq('id', req.id).maybeSingle();
    if (existenteAnexo) { anexoUrl = existenteAnexo.anexo_url || ''; anexoNome = existenteAnexo.anexo_nome || ''; }
  }

  const statusFinal = ehNovo ? 'PENDENTE' : req.status; // todo chamado novo abre PENDENTE — reforçado aqui, não confia só no front

  // Solução só pode vir de uma movimentação de finalização — o formulário
  // geral do atendimento não pode alterar esse campo à mão, nem fechar o
  // chamado (EM VALIDAÇÃO/CONCLUÍDO) sem uma solução já registrada
  if (!ehNovo) {
    const { data: existenteSolucao } = await db.from('atendimentos').select('status,solucao').eq('id', req.id).maybeSingle();
    if (existenteSolucao) {
      const solucaoRecebida = String(req.solucao || '').trim();
      const solucaoAtual = String(existenteSolucao.solucao || '').trim();
      if (solucaoRecebida !== solucaoAtual) {
        return { ok: false, erro: 'A Solução só pode ser preenchida através de uma movimentação de finalização — abra o chat do atendimento e clique em "Finalizar atendimento".' };
      }
      if (STATUS_FECHAMENTO.has(statusFinal) && existenteSolucao.status !== statusFinal && !solucaoAtual) {
        return { ok: false, erro: 'Não é possível fechar o atendimento sem uma Solução — informe pelo menos uma movimentação de finalização.' };
      }
    }
  }

  // marca a partir de quando o chamado entrou em "Em Validação" — usado
  // pra saber quando expira o prazo de validação automática; sai desse
  // status (validado pelo usuário, ou voltou pra outro status qualquer)
  // e a marca é limpa
  let emValidacaoDesde: string | null = null;
  if (!ehNovo && statusFinal === 'EM VALIDAÇÃO') {
    const { data: existenteStatus } = await db.from('atendimentos').select('status,em_validacao_desde').eq('id', req.id).maybeSingle();
    emValidacaoDesde = (existenteStatus && existenteStatus.status === 'EM VALIDAÇÃO')
      ? existenteStatus.em_validacao_desde
      : new Date().toISOString();
  }

  const registro = {
    id: req.id || gerarId(),
    data: req.data, mes, cliente: req.cliente, usuario: req.usuario, tipo: req.tipo,
    segmento: req.segmento || '', modulo: req.modulo || '', submodulo: req.submodulo || '',
    atendente: req.atendente || '', assunto: req.assunto || '', detalhe: req.detalhe || '',
    hi: req.hi || '00:00', inter: req.inter || '00:00', hf: req.hf || '00:00',
    qtd, vha: ananda, total_ananda: qtd * ananda, vhr: real, total_real: qtd * real, status: statusFinal,
    anexo_url: anexoUrl, anexo_nome: anexoNome, solucao: req.solucao || '',
    // Data Final (Prevista) some auto-preenchida com hoje quando o chamado vira
    // CONCLUÍDO sem ela ter sido informada (fica só como registro de quando fechou)
    data_prevista: req.dataPrevista || (statusFinal === 'CONCLUÍDO' ? dataAtualIso() : ''),
    atendente2: contaAtendente2 ? atendente2Nome : '', horas_atendente2: horasAtendente2,
    vha2: ananda2, total_ananda2: horasAtendente2 * ananda2,
    em_validacao_desde: emValidacaoDesde,
  };

  if (ehNovo) {
    const { error: erroInsert } = await db.from('atendimentos').insert({ ...registro, empresa_id: req.empresaId || (cliente ? cliente.empresa_id : null) });
    if (erroInsert) return { ok: false, erro: 'Erro ao salvar: ' + erroInsert.message };
    await registrarHistorico(registro.id, `Chamado aberto por ${req.usuario} (status: ${registro.status})`);
    if (anexoUrl) {
      await db.from('anexos').insert({ id: gerarId(), atendimento_id: registro.id, nome: anexoNome, url: anexoUrl });
    }
  } else {
    const { data: existente } = await db.from('atendimentos').select('status').eq('id', req.id).maybeSingle();
    if (existente && existente.status !== registro.status) {
      await registrarHistorico(registro.id, `Status alterado de ${existente.status} para ${registro.status}`);
      await notificarStatusAlterado(registro, existente.status);
    }
    const { error: erroUpdate } = await db.from('atendimentos').update(registro).eq('id', req.id);
    if (erroUpdate) return { ok: false, erro: 'Erro ao salvar: ' + erroUpdate.message };
  }

  if (ehNovo) {
    await enviarEmailsNovoAtendimento(registro);
    await notificarNovoAtendimento(registro);
  }

  const atendimento = await atendimentoUnicoParaFrontend(registro.id, req.contaId);
  return { ok: true, id: registro.id, atendimento };
}

async function acaoExcluirAtendimento(req: any) {
  await db.from('atendimentos').delete().eq('id', req.id);
  return { ok: true };
}

// o próprio usuário solicitante aprova a validação do chamado (some com o
// prazo de 48h/etc — se ele não aprovar, o cron de validação automática
// faz a mesma coisa mais tarde)
async function acaoAprovarValidacao(req: any) {
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  const { data: atendimento } = await db.from('atendimentos').select('*').eq('id', req.id).maybeSingle();
  if (!atendimento) return { ok: false, erro: 'Atendimento não encontrado.' };
  if (conta.perfil !== 'USUARIO' || atendimento.usuario !== conta.nome) {
    return { ok: false, erro: 'Só o usuário solicitante pode aprovar a validação desse chamado.' };
  }
  if (atendimento.status !== 'EM VALIDAÇÃO') return { ok: false, erro: 'Esse chamado não está em validação.' };

  const { error } = await db.from('atendimentos').update({ status: 'CONCLUÍDO', em_validacao_desde: null }).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  await registrarHistorico(req.id, `Validação aprovada por ${conta.nome}`);
  await notificarStatusAlterado({ ...atendimento, status: 'CONCLUÍDO' }, 'EM VALIDAÇÃO');
  const atendimentoAtualizado = await atendimentoUnicoParaFrontend(req.id, req.contaId);
  return { ok: true, atendimento: atendimentoAtualizado };
}

// o usuário solicitante rejeita a validação (achou que não ficou certo) —
// o chamado volta pra "NÃO VALIDADO" pro atendente revisar e corrigir, em
// vez de simplesmente ficar preso em "Em Validação" até o prazo estourar
async function acaoRejeitarValidacao(req: any) {
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  const { data: atendimento } = await db.from('atendimentos').select('*').eq('id', req.id).maybeSingle();
  if (!atendimento) return { ok: false, erro: 'Atendimento não encontrado.' };
  if (conta.perfil !== 'USUARIO' || atendimento.usuario !== conta.nome) {
    return { ok: false, erro: 'Só o usuário solicitante pode rejeitar a validação desse chamado.' };
  }
  if (atendimento.status !== 'EM VALIDAÇÃO') return { ok: false, erro: 'Esse chamado não está em validação.' };

  const motivo = String(req.motivo || '').trim();
  const { error } = await db.from('atendimentos').update({ status: 'NÃO VALIDADO', em_validacao_desde: null }).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  await registrarHistorico(req.id, `Validação rejeitada por ${conta.nome}${motivo ? ': ' + motivo : ''}`);
  await notificarStatusAlterado({ ...atendimento, status: 'NÃO VALIDADO' }, 'EM VALIDAÇÃO');
  const atendimentoAtualizado = await atendimentoUnicoParaFrontend(req.id, req.contaId);
  return { ok: true, atendimento: atendimentoAtualizado };
}

/* ---------- anexos (Supabase Storage no lugar do Google Drive) ---------- */
async function salvarAnexo(base64: string, tipo: string, nomeOriginal: string) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const caminho = `${Date.now()}-${(nomeOriginal || 'anexo').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const { error } = await db.storage.from('anexos').upload(caminho, bytes, { contentType: tipo || 'application/octet-stream', upsert: false });
  if (error) throw error;
  const { data } = db.storage.from('anexos').getPublicUrl(caminho);
  return { url: data.publicUrl, nome: nomeOriginal || caminho };
}

// Upload avulso — usado pelas imagens inseridas dentro do texto rico da
// Solução. Só faz o upload e devolve a URL, não fica vinculado a nada.
async function acaoUploadImagem(req: any) {
  try {
    const salvo = await salvarAnexo(req.base64, req.tipo, req.nome);
    return { ok: true, url: salvo.url, nome: salvo.nome };
  } catch (e) {
    return { ok: false, erro: 'Não foi possível enviar a imagem.' };
  }
}

// Múltiplos anexos por atendimento (tabela "anexos", separada da coluna
// única antiga anexo_url/anexo_nome).
async function acaoListarAnexos(req: any) {
  const { data, error } = await db.from('anexos').select('*').eq('atendimento_id', req.atendimentoId).is('movimentacao_id', null).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, anexos: (data || []).map((a: any) => ({ id: a.id, atendimentoId: a.atendimento_id, nome: a.nome, url: a.url })) };
}

async function acaoAdicionarAnexo(req: any) {
  if (!req.atendimentoId) return { ok: false, erro: 'Atendimento não informado.' };
  try {
    const salvo = await salvarAnexo(req.base64, req.tipo, req.nome);
    const registro = { id: gerarId(), atendimento_id: req.atendimentoId, nome: salvo.nome, url: salvo.url };
    const { error } = await db.from('anexos').insert(registro);
    if (error) return { ok: false, erro: error.message };
    return { ok: true, anexo: { id: registro.id, atendimentoId: req.atendimentoId, nome: registro.nome, url: registro.url } };
  } catch (e) {
    return { ok: false, erro: 'Não foi possível enviar o anexo.' };
  }
}

async function acaoRemoverAnexo(req: any) {
  await db.from('anexos').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- e-mail (via Gmail — opcional) ---------- */
async function enviarEmailsNovoAtendimento(registro: any) {
  if (!gmailTransporter) { console.log('[email] GMAIL_USER/GMAIL_APP_PASSWORD não configurados — pulando envio de e-mail.'); return; }
  try {
    const { data: contasList } = await db.from('contas').select('*');
    const contas = contasList || [];
    const destinatarios = new Set<string>();

    const contaUsuario = contas.find((c: any) => c.perfil === 'USUARIO' && c.nome === registro.usuario);
    if (contaUsuario && contaUsuario.email) destinatarios.add(contaUsuario.email);

    if (registro.atendente) {
      const contaAtendente = contas.find((c: any) => c.perfil === 'ATENDENTE' && c.nome === registro.atendente);
      if (contaAtendente && contaAtendente.email) destinatarios.add(contaAtendente.email);
    } else {
      contas.filter((c: any) => c.perfil === 'ATENDENTE' && c.email).forEach((c: any) => destinatarios.add(c.email));
    }

    if (destinatarios.size === 0) { console.log('[email] Nenhum destinatário com e-mail cadastrado pra este atendimento — ninguém tem e-mail preenchido em Cadastros.'); return; }

    const assunto = `Novo atendimento aberto #${registro.id} — ${registro.cliente} / ${registro.usuario}`;
    const corpo = [
      'Um novo atendimento foi registrado.', '',
      `Nº do atendimento: ${registro.id}`,
      `Cliente: ${registro.cliente}`,
      `Usuário solicitante: ${registro.usuario}`,
      `Atendente: ${registro.atendente || '(a definir — qualquer atendente pode assumir)'}`,
      `Data: ${registro.data}`,
      `Tipo: ${registro.tipo}`,
      registro.modulo ? `Módulo: ${registro.modulo}` : '',
      registro.submodulo ? `Sub módulo: ${registro.submodulo}` : '',
      registro.assunto ? `Assunto: ${registro.assunto}` : '',
      registro.detalhe ? `Detalhe: ${textoSimples(registro.detalhe)}` : '',
      '', `Acesse o sistema: ${URL_APP}`,
    ].filter(Boolean).join('\n');

    console.log(`[email] Enviando pra: ${[...destinatarios].join(', ')}`);
    await Promise.all([...destinatarios].map(async (email) => {
      try {
        await gmailTransporter!.sendMail({ from: `"Controle de Atendimentos" <${GMAIL_USER}>`, to: email, subject: assunto, text: corpo });
        console.log(`[email] Enviado com sucesso pra ${email}`);
      } catch (erroEnvio: any) {
        console.error(`[email] Erro ao enviar pra ${email}:`, erroEnvio && erroEnvio.message);
      }
    }));
  } catch (_e: any) {
    console.error('[email] Erro inesperado ao montar/enviar e-mails:', _e && _e.message);
  }
}

/* ---------- notificações push (opcional — veja o LEIA-ME.md pra ativar) ---------- */

// manda pra ambos os canais — Web Push (navegador/PWA) e FCM (app Android
// nativo) — cada um só faz alguma coisa se estiver configurado
async function enviarPushParaContas(contaIds: (string | null | undefined)[], titulo: string, corpo: string, urlDestino?: string) {
  const idsUnicos = [...new Set(contaIds.filter((id): id is string => !!id))];
  if (idsUnicos.length === 0) { console.log('[push] Nenhuma conta pra notificar neste evento.'); return; }
  await Promise.all([
    enviarWebPushParaContas(idsUnicos, titulo, corpo, urlDestino),
    enviarFcmParaContas(idsUnicos, titulo, corpo, urlDestino),
  ]);
}

// manda a notificação de verdade pra cada inscrição (aparelho) das contas
// informadas; se uma inscrição estiver morta (410/404 — usuário desinstalou
// o app, trocou de aparelho, etc.), apaga ela sozinho pra não tentar de novo
async function enviarWebPushParaContas(idsUnicos: string[], titulo: string, corpo: string, urlDestino?: string) {
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) { console.log('[push] Chaves VAPID não configuradas — pulando envio de notificação web.'); return; }
  try {
    const { data: inscricoes, error: erroInscricoes } = await db.from('push_inscricoes').select('*').in('conta_id', idsUnicos);
    if (erroInscricoes) { console.error('[push] Erro ao buscar inscrições:', erroInscricoes.message); return; }
    if (!inscricoes || inscricoes.length === 0) { console.log(`[push] Nenhuma inscrição ativa pras contas ${idsUnicos.join(', ')} — a pessoa ainda não clicou em "🔔 Avisos" nesse aparelho.`); return; }
    console.log(`[push] Enviando pra ${inscricoes.length} inscrição(ões).`);
    const payload = JSON.stringify({ title: titulo, body: corpo, url: urlDestino || URL_APP });
    await Promise.all(inscricoes.map(async (i: any) => {
      try {
        await webpush.sendNotification({ endpoint: i.endpoint, keys: { p256dh: i.p256dh, auth: i.auth } }, payload);
        console.log(`[push] Enviado com sucesso pra inscrição ${i.id}`);
      } catch (e: any) {
        console.error(`[push] Falha ao enviar pra inscrição ${i.id} — status ${e && e.statusCode}: ${e && e.body}`);
        if (e && (e.statusCode === 410 || e.statusCode === 404)) {
          await db.from('push_inscricoes').delete().eq('id', i.id);
          console.log(`[push] Inscrição ${i.id} removida (expirada/inválida).`);
        }
      }
    }));
  } catch (_e: any) {
    console.error('[push] Erro inesperado ao enviar notificações web:', _e && _e.message);
  }
}

/* ---------- notificações nativas do app Android (FCM) ---------- */

let fcmAccessTokenCache: { token: string; expiraEm: number } | null = null;

function base64urlDeBytes(bytes: Uint8Array): string {
  let binario = '';
  for (const b of bytes) binario += String.fromCharCode(b);
  return btoa(binario).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64urlDeJson(obj: any): string {
  return base64urlDeBytes(new TextEncoder().encode(JSON.stringify(obj)));
}
function pemParaArrayBuffer(pem: string): ArrayBuffer {
  const base64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s+/g, '');
  const binario = atob(base64);
  const bytes = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);
  return bytes.buffer;
}

// gera (e cacheia até quase expirar) um access token OAuth2 pra chamar a API
// do Firebase Cloud Messaging, assinando um JWT com a chave privada da conta
// de serviço — só com Web Crypto (já vem no Deno), sem lib nenhuma
async function obterAccessTokenFcm(contaServico: any): Promise<string | null> {
  const agora = Math.floor(Date.now() / 1000);
  if (fcmAccessTokenCache && fcmAccessTokenCache.expiraEm > agora + 60) return fcmAccessTokenCache.token;

  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: contaServico.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: agora,
    exp: agora + 3600,
  };
  const semAssinar = `${base64urlDeJson(header)}.${base64urlDeJson(claims)}`;

  try {
    const chavePrivada = await crypto.subtle.importKey(
      'pkcs8', pemParaArrayBuffer(contaServico.private_key),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']
    );
    const assinatura = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', chavePrivada, new TextEncoder().encode(semAssinar));
    const jwt = `${semAssinar}.${base64urlDeBytes(new Uint8Array(assinatura))}`;

    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    });
    const dados = await resp.json();
    if (!resp.ok || !dados.access_token) { console.error('[push-fcm] Erro ao obter access token:', dados); return null; }
    fcmAccessTokenCache = { token: dados.access_token, expiraEm: agora + (dados.expires_in || 3600) };
    return dados.access_token;
  } catch (e: any) {
    console.error('[push-fcm] Erro inesperado ao gerar access token:', e && e.message);
    return null;
  }
}

async function enviarFcmParaContas(idsUnicos: string[], titulo: string, corpo: string, urlDestino?: string) {
  if (!FCM_SERVICE_ACCOUNT_JSON) { console.log('[push-fcm] Conta de serviço não configurada — pulando envio de notificação nativa (Android).'); return; }
  let contaServico: any;
  try { contaServico = JSON.parse(FCM_SERVICE_ACCOUNT_JSON); } catch { console.error('[push-fcm] FCM_SERVICE_ACCOUNT_JSON não é um JSON válido.'); return; }

  try {
    const { data: tokens, error } = await db.from('push_fcm_tokens').select('*').in('conta_id', idsUnicos);
    if (error) { console.error('[push-fcm] Erro ao buscar tokens:', error.message); return; }
    if (!tokens || tokens.length === 0) { console.log(`[push-fcm] Nenhum aparelho Android registrado pras contas ${idsUnicos.join(', ')}.`); return; }

    const accessToken = await obterAccessTokenFcm(contaServico);
    if (!accessToken) return;

    console.log(`[push-fcm] Enviando pra ${tokens.length} aparelho(s) Android.`);
    await Promise.all(tokens.map(async (t: any) => {
      try {
        const resp = await fetch(`https://fcm.googleapis.com/v1/projects/${contaServico.project_id}/messages:send`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: {
              token: t.token,
              notification: { title: titulo, body: corpo },
              data: { url: urlDestino || URL_APP },
            },
          }),
        });
        if (resp.ok) { console.log(`[push-fcm] Enviado com sucesso pro token ${t.id}`); return; }
        const erroResp = await resp.json().catch(() => ({}));
        console.error(`[push-fcm] Falha ao enviar pro token ${t.id}:`, erroResp);
        const status = erroResp && erroResp.error && erroResp.error.status;
        if (status === 'UNREGISTERED' || status === 'NOT_FOUND' || status === 'INVALID_ARGUMENT') {
          await db.from('push_fcm_tokens').delete().eq('id', t.id);
          console.log(`[push-fcm] Token ${t.id} removido (expirado/inválido).`);
        }
      } catch (e: any) {
        console.error(`[push-fcm] Erro inesperado ao enviar pro token ${t.id}:`, e && e.message);
      }
    }));
  } catch (_e: any) {
    console.error('[push-fcm] Erro inesperado ao enviar notificações nativas:', _e && _e.message);
  }
}

// mesma lógica de destinatário do e-mail de "chamado aberto", mas devolvendo
// os IDs das contas (o push precisa disso, não do e-mail)
async function contasParaNotificarNovoAtendimento(registro: any): Promise<string[]> {
  const { data: contasList } = await db.from('contas').select('id,nome,perfil');
  const contas = contasList || [];
  const ids = new Set<string>();
  const contaUsuario = contas.find((c: any) => c.perfil === 'USUARIO' && c.nome === registro.usuario);
  if (contaUsuario) ids.add(contaUsuario.id);
  if (registro.atendente) {
    const contaAtendente = contas.find((c: any) => c.perfil === 'ATENDENTE' && c.nome === registro.atendente);
    if (contaAtendente) ids.add(contaAtendente.id);
  } else {
    contas.filter((c: any) => c.perfil === 'ATENDENTE').forEach((c: any) => ids.add(c.id));
  }
  return [...ids];
}

async function notificarNovoAtendimento(registro: any) {
  const ids = await contasParaNotificarNovoAtendimento(registro);
  await enviarPushParaContas(ids, 'Novo chamado aberto', `${registro.cliente} — ${registro.usuario}: ${(registro.detalhe || '').replace(/<[^>]*>/g, '').slice(0, 80)}`);
}

async function notificarStatusAlterado(registro: any, statusAnterior: string) {
  const { data: contasList } = await db.from('contas').select('id,nome,perfil');
  const contas = contasList || [];
  const ids = new Set<string>();
  const contaUsuario = contas.find((c: any) => c.perfil === 'USUARIO' && c.nome === registro.usuario);
  if (contaUsuario) ids.add(contaUsuario.id);
  if (registro.atendente) {
    const contaAtendente = contas.find((c: any) => c.perfil === 'ATENDENTE' && c.nome === registro.atendente);
    if (contaAtendente) ids.add(contaAtendente.id);
  }
  await enviarPushParaContas([...ids], 'Status alterado', `${registro.cliente} — de ${statusAnterior} para ${registro.status}`);
}

async function notificarNovaMensagem(atendimentoId: string, autorNome: string, autorPerfil: string, texto: string) {
  const { data: atendimento } = await db.from('atendimentos').select('cliente,usuario,atendente').eq('id', atendimentoId).maybeSingle();
  if (!atendimento) return;
  const { data: contasList } = await db.from('contas').select('id,nome,perfil');
  const contas = contasList || [];
  const ids = new Set<string>();

  if (autorPerfil === 'USUARIO') {
    // usuário escreveu — avisa o atendente responsável (ou todos, se ninguém pegou o chamado ainda)
    if (atendimento.atendente) {
      const c = contas.find((c: any) => c.perfil === 'ATENDENTE' && c.nome === atendimento.atendente);
      if (c) ids.add(c.id);
    } else {
      contas.filter((c: any) => c.perfil === 'ATENDENTE').forEach((c: any) => ids.add(c.id));
    }
  } else {
    // atendente/admin escreveu — avisa o usuário que abriu o chamado
    const c = contas.find((c: any) => c.perfil === 'USUARIO' && c.nome === atendimento.usuario);
    if (c) ids.add(c.id);
  }

  await enviarPushParaContas([...ids], `Nova mensagem — ${autorNome}`, texto.slice(0, 100));
}

/* ---------- movimentações (substitui a "Conversa" simples) ---------- */
async function notificarNovaMovimentacao(atendimento: any, autorNome: string, autorPerfil: string, texto: string) {
  const { data: contasList } = await db.from('contas').select('*');
  const contas = contasList || [];

  // push — mesma lógica de sempre: avisa "o outro lado" da conversa
  const idsPush = new Set<string>();
  if (autorPerfil === 'USUARIO') {
    if (atendimento.atendente) {
      const c = contas.find((c: any) => c.perfil === 'ATENDENTE' && c.nome === atendimento.atendente);
      if (c) idsPush.add(c.id);
    } else {
      contas.filter((c: any) => c.perfil === 'ATENDENTE').forEach((c: any) => idsPush.add(c.id));
    }
  } else {
    const c = contas.find((c: any) => c.perfil === 'USUARIO' && c.nome === atendimento.usuario);
    if (c) idsPush.add(c.id);
  }
  await enviarPushParaContas([...idsPush], `Nova movimentação — ${autorNome}`, textoSimples(texto, 100));

  // e-mail — aqui é diferente do push: manda pros DOIS lados (usuário e
  // atendente), não só pro "outro lado"; a única exceção é não avisar a
  // própria pessoa que acabou de postar a movimentação
  if (!gmailTransporter) { console.log('[email] Gmail não configurado — pulando notificação de movimentação.'); return; }
  try {
    const destinatarios = new Set<string>();
    const contaUsuario = contas.find((c: any) => c.perfil === 'USUARIO' && c.nome === atendimento.usuario);
    if (contaUsuario && contaUsuario.email && contaUsuario.nome !== autorNome) destinatarios.add(contaUsuario.email);
    if (atendimento.atendente) {
      const contaAtendente = contas.find((c: any) => c.perfil === 'ATENDENTE' && c.nome === atendimento.atendente);
      if (contaAtendente && contaAtendente.email && contaAtendente.nome !== autorNome) destinatarios.add(contaAtendente.email);
    }
    if (destinatarios.size === 0) { console.log('[email] Nenhum destinatário com e-mail pra essa movimentação.'); return; }

    const rotulo = autorPerfil === 'USUARIO' ? 'Usuário' : autorPerfil === 'ATENDENTE' ? 'Atendente' : 'Admin';
    const assunto = `Nova movimentação #${atendimento.id} — ${atendimento.cliente} / ${atendimento.usuario}`;
    const corpo = [
      `${autorNome} (${rotulo}) adicionou uma nova movimentação no atendimento #${atendimento.id}:`, '',
      textoSimples(texto), '', `Acesse o sistema: ${URL_APP}`,
    ].join('\n');

    console.log(`[email] Movimentação — enviando pra: ${[...destinatarios].join(', ')}`);
    await Promise.all([...destinatarios].map(async (email) => {
      try {
        await gmailTransporter!.sendMail({ from: `"Controle de Atendimentos" <${GMAIL_USER}>`, to: email, subject: assunto, text: corpo });
        console.log(`[email] Movimentação enviada pra ${email}`);
      } catch (e: any) {
        console.error(`[email] Falha ao enviar movimentação pra ${email}:`, e && e.message);
      }
    }));
  } catch (e: any) {
    console.error('[email] Erro inesperado ao notificar movimentação:', e && e.message);
  }
}

async function acaoListarMovimentacoes(req: any) {
  if (!req.atendimentoId) return { ok: false, erro: 'Atendimento não informado.' };
  const { data: movs, error } = await db.from('movimentacoes').select('*').eq('atendimento_id', req.atendimentoId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  // marca como "vista" pra essa conta — é isso que apaga a bolinha de
  // movimentação não lida na lista/menu depois que a pessoa abre o chamado
  if (req.contaId) {
    await db.from('atendimento_visto')
      .upsert({ atendimento_id: req.atendimentoId, conta_id: req.contaId, visto_em: new Date().toISOString() });
  }
  const { data: anexosMov } = await db.from('anexos').select('*').eq('atendimento_id', req.atendimentoId).not('movimentacao_id', 'is', null);
  const anexosPorMov: Record<string, any[]> = {};
  (anexosMov || []).forEach((a: any) => {
    if (!anexosPorMov[a.movimentacao_id]) anexosPorMov[a.movimentacao_id] = [];
    anexosPorMov[a.movimentacao_id].push({ id: a.id, nome: a.nome, url: a.url });
  });
  return {
    ok: true,
    movimentacoes: (movs || []).map((m: any) => ({
      id: m.id, atendimentoId: m.atendimento_id, autorNome: m.autor_nome, autorPerfil: m.autor_perfil,
      texto: m.texto, respondendoA: m.respondendo_a || null, criadoEm: m.criado_em,
      anexos: anexosPorMov[m.id] || [],
      dataInicial: m.data_inicial || '', horaInicial: m.hora_inicial || '',
      dataFinal: m.data_final || '', horaFinal: m.hora_final || '', intervaloMin: m.intervalo_min || 0,
      ehResposta: !!m.eh_resposta,
    })),
  };
}

// versão em lote de acaoListarMovimentacoes, pro Construtor de Relatório
// (opção "incluir movimentações") — sem endpoint em massa até agora, cada
// atendimento só buscava sua conversa sob demanda ao abrir o chat. Não
// marca como "vista" (isso é coisa da tela de chat) nem traz anexos (o
// relatório só usa o texto) — mais leve de propósito pra não pesar num
// relatório com muitos atendimentos de uma vez
async function acaoListarMovimentacoesEmLote(req: any) {
  const ids: string[] = Array.isArray(req.atendimentoIds) ? req.atendimentoIds.filter(Boolean) : [];
  if (ids.length === 0) return { ok: true, movimentacoesPorAtendimento: {} };
  const { data: movs, error } = await db.from('movimentacoes').select('*').in('atendimento_id', ids).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  const porAtendimento: Record<string, any[]> = {};
  (movs || []).forEach((m: any) => {
    const item = {
      id: m.id, atendimentoId: m.atendimento_id, autorNome: m.autor_nome, autorPerfil: m.autor_perfil,
      texto: m.texto, respondendoA: m.respondendo_a || null, criadoEm: m.criado_em,
      dataInicial: m.data_inicial || '', horaInicial: m.hora_inicial || '',
      dataFinal: m.data_final || '', horaFinal: m.hora_final || '', intervaloMin: m.intervalo_min || 0,
      ehResposta: !!m.eh_resposta,
    };
    if (!porAtendimento[m.atendimento_id]) porAtendimento[m.atendimento_id] = [];
    porAtendimento[m.atendimento_id].push(item);
  });
  return { ok: true, movimentacoesPorAtendimento: porAtendimento };
}

async function acaoCriarMovimentacao(req: any) {
  if (!req.atendimentoId) return { ok: false, erro: 'Atendimento não informado.' };
  const texto = String(req.texto || '').trim();
  if (!texto && !req.anexoBase64) return { ok: false, erro: 'Escreva algo ou anexe um arquivo.' };

  const { data: atendimento } = await db.from('atendimentos').select('id,status,cliente,usuario,atendente').eq('id', req.atendimentoId).maybeSingle();
  if (!atendimento) return { ok: false, erro: 'Atendimento não encontrado.' };
  if (atendimento.status === 'CONCLUÍDO') return { ok: false, erro: 'Esse atendimento já foi concluído — não é possível adicionar novas movimentações.' };

  // "finalizar": quem atende indica, junto com a movimentação, que terminou
  // — o chamado vai pra EM VALIDAÇÃO aguardando o usuário confirmar (ou
  // rejeitar, via acaoRejeitarValidacao). Só quem atende finaliza.
  const finalizar = !!req.finalizar;
  if (finalizar && req.autorPerfil === 'USUARIO') {
    return { ok: false, erro: 'Só quem atende pode finalizar o atendimento.' };
  }

  // apuração de tempo (Data/Horário Inicial e Final + Intervalo) é exclusiva
  // de quem atende — pro Usuário a movimentação continua só texto/anexo,
  // mesmo que o payload venha com esses campos preenchidos; marcado como
  // "é uma resposta", nunca apura tempo (fica em 0h), mesmo se algum campo
  // de data/horário tiver vindo preenchido — não precisa informar horário
  const ehResposta = !!req.ehResposta;
  const usaTempo = !ehResposta && req.autorPerfil !== 'USUARIO' && req.dataInicial && req.horaInicial && req.dataFinal && req.horaFinal;
  let camposTempo: Record<string, unknown> = { data_inicial: '', hora_inicial: '', data_final: '', hora_final: '', intervalo_min: 0 };
  if (usaTempo) {
    if (new Date(`${req.dataFinal}T${req.horaFinal}:00`) <= new Date(`${req.dataInicial}T${req.horaInicial}:00`)) {
      return { ok: false, erro: 'O horário final precisa ser depois do horário inicial.' };
    }
    const intervaloMin = Number(req.intervaloMin) || 0;
    if (calcularQtdMovimentacao(req.dataInicial, req.horaInicial, req.dataFinal, req.horaFinal, intervaloMin) <= 0) {
      return { ok: false, erro: 'O intervalo não pode ser maior ou igual ao período todo.' };
    }
    const conflito = await acharMovimentacaoSobreposta(req.atendimentoId, req.dataInicial, req.horaInicial, req.dataFinal, req.horaFinal);
    if (conflito) {
      const outroAtendimento = conflito.atendimento_id !== req.atendimentoId ? ` (atendimento #${conflito.atendimento_id})` : '';
      return { ok: false, erro: `Esse período sobrepõe uma movimentação de ${conflito.autor_nome}${outroAtendimento} (${conflito.hora_inicial}–${conflito.hora_final} em ${String(conflito.data_inicial).split('-').reverse().join('/')}). Ajuste o horário.` };
    }
    camposTempo = { data_inicial: req.dataInicial, hora_inicial: req.horaInicial, data_final: req.dataFinal, hora_final: req.horaFinal, intervalo_min: intervaloMin };
  }

  const registro = {
    id: gerarId(), atendimento_id: req.atendimentoId, autor_nome: req.autorNome, autor_perfil: req.autorPerfil,
    texto: texto || '(anexo)', respondendo_a: req.respondendoA || null, eh_resposta: ehResposta, ...camposTempo,
  };
  const { error } = await db.from('movimentacoes').insert(registro);
  if (error) return { ok: false, erro: error.message };
  if (usaTempo) await recalcularQtdAtendimento(req.atendimentoId);

  // marca a hora da movimentação nova no atendimento (é o que acende a
  // bolinha de "não lida" pra todo mundo, exceto quem acabou de escrever) e
  // já marca como "vista" pra quem escreveu, senão a própria pessoa veria a
  // bolinha no chamado em que ela mesma acabou de responder
  const agora = new Date().toISOString();
  await db.from('atendimentos').update({ ultima_movimentacao_em: agora }).eq('id', req.atendimentoId);
  if (req.contaId) {
    await db.from('atendimento_visto')
      .upsert({ atendimento_id: req.atendimentoId, conta_id: req.contaId, visto_em: agora });
  }

  let anexoSalvo = null;
  if (req.anexoBase64) {
    try {
      const salvo = await salvarAnexo(req.anexoBase64, req.anexoTipo, req.anexoNome);
      const anexoRegistro = { id: gerarId(), atendimento_id: req.atendimentoId, movimentacao_id: registro.id, nome: salvo.nome, url: salvo.url };
      await db.from('anexos').insert(anexoRegistro);
      anexoSalvo = { id: anexoRegistro.id, nome: anexoRegistro.nome, url: anexoRegistro.url };
    } catch (_e) {
      // a movimentação já foi salva — só o anexo falhou, não interrompe o resto
    }
  }

  await notificarNovaMovimentacao(atendimento, req.autorNome, req.autorPerfil, texto);

  let atendimentoAtualizado = null;
  if (finalizar) {
    // a movimentação que finaliza o atendimento vira também o registro de
    // Solução — replicada pra não depender de reescrever o mesmo texto de
    // novo lá no formulário de edição
    const dadosFinal: Record<string, unknown> = { solucao: registro.texto };
    if (atendimento.status !== 'EM VALIDAÇÃO') {
      dadosFinal.status = 'EM VALIDAÇÃO';
      dadosFinal.em_validacao_desde = agora;
    }
    await db.from('atendimentos').update(dadosFinal).eq('id', req.atendimentoId);
    if (atendimento.status !== 'EM VALIDAÇÃO') {
      await registrarHistorico(req.atendimentoId, `Status alterado de ${atendimento.status} para EM VALIDAÇÃO`);
      await notificarStatusAlterado({ ...atendimento, status: 'EM VALIDAÇÃO' }, atendimento.status);
    }
    atendimentoAtualizado = await atendimentoUnicoParaFrontend(req.atendimentoId, req.contaId);
  }

  return { ok: true, id: registro.id, anexo: anexoSalvo, finalizado: finalizar, atendimento: atendimentoAtualizado };
}

async function acaoAtualizarMovimentacao(req: any) {
  if (!req.id) return { ok: false, erro: 'Movimentação não informada.' };
  const { data: mov } = await db.from('movimentacoes').select('*').eq('id', req.id).maybeSingle();
  if (!mov) return { ok: false, erro: 'Movimentação não encontrada.' };
  const { data: conta } = await db.from('contas').select('nome,perfil,eh_administrador').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  if (!ehAdminEfetivo(conta) && conta.nome !== mov.autor_nome) return { ok: false, erro: 'Você só pode editar suas próprias movimentações.' };

  const { data: atendimento } = await db.from('atendimentos').select('status').eq('id', mov.atendimento_id).maybeSingle();
  if (atendimento && atendimento.status === 'CONCLUÍDO') return { ok: false, erro: 'Esse atendimento já foi concluído — não é possível editar movimentações.' };

  const texto = String(req.texto || '').trim();
  if (!texto) return { ok: false, erro: 'Escreva algo.' };

  const atualizacao: Record<string, unknown> = { texto };
  // marcado como "é uma resposta", zera qualquer tempo que já estivesse
  // apurado — não precisa mais informar horário, o cálculo vira 0h
  const ehResposta = req.ehResposta !== undefined ? !!req.ehResposta : !!mov.eh_resposta;
  atualizacao.eh_resposta = ehResposta;
  // só quem já podia ter apurado tempo mexe nesses campos aqui — pra Usuário
  // (ou quando o payload não manda os 4 campos, ou virou resposta) não
  // toca no que já estava salvo, exceto pra zerar quando virou resposta
  const usaTempo = !ehResposta && mov.autor_perfil !== 'USUARIO' && req.dataInicial && req.horaInicial && req.dataFinal && req.horaFinal;
  if (usaTempo) {
    if (new Date(`${req.dataFinal}T${req.horaFinal}:00`) <= new Date(`${req.dataInicial}T${req.horaInicial}:00`)) {
      return { ok: false, erro: 'O horário final precisa ser depois do horário inicial.' };
    }
    const intervaloMin = Number(req.intervaloMin) || 0;
    if (calcularQtdMovimentacao(req.dataInicial, req.horaInicial, req.dataFinal, req.horaFinal, intervaloMin) <= 0) {
      return { ok: false, erro: 'O intervalo não pode ser maior ou igual ao período todo.' };
    }
    const conflito = await acharMovimentacaoSobreposta(mov.atendimento_id, req.dataInicial, req.horaInicial, req.dataFinal, req.horaFinal, req.id);
    if (conflito) {
      const outroAtendimento = conflito.atendimento_id !== mov.atendimento_id ? ` (atendimento #${conflito.atendimento_id})` : '';
      return { ok: false, erro: `Esse período sobrepõe uma movimentação de ${conflito.autor_nome}${outroAtendimento} (${conflito.hora_inicial}–${conflito.hora_final} em ${String(conflito.data_inicial).split('-').reverse().join('/')}). Ajuste o horário.` };
    }
    Object.assign(atualizacao, { data_inicial: req.dataInicial, hora_inicial: req.horaInicial, data_final: req.dataFinal, hora_final: req.horaFinal, intervalo_min: intervaloMin });
  } else if (ehResposta) {
    Object.assign(atualizacao, { data_inicial: '', hora_inicial: '', data_final: '', hora_final: '', intervalo_min: 0 });
  }

  const { error } = await db.from('movimentacoes').update(atualizacao).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  if (usaTempo || mov.data_inicial) await recalcularQtdAtendimento(mov.atendimento_id);
  return { ok: true };
}

async function acaoRemoverMovimentacao(req: any) {
  if (!req.id) return { ok: false, erro: 'Movimentação não informada.' };
  const { data: mov } = await db.from('movimentacoes').select('*').eq('id', req.id).maybeSingle();
  if (!mov) return { ok: false, erro: 'Movimentação não encontrada.' };
  const { data: conta } = await db.from('contas').select('nome,perfil,eh_administrador').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  if (!ehAdminEfetivo(conta) && conta.nome !== mov.autor_nome) return { ok: false, erro: 'Você só pode excluir suas próprias movimentações.' };

  const { data: atendimento } = await db.from('atendimentos').select('status').eq('id', mov.atendimento_id).maybeSingle();
  if (atendimento && atendimento.status === 'CONCLUÍDO') return { ok: false, erro: 'Esse atendimento já foi concluído — não é possível excluir movimentações.' };

  await db.from('anexos').delete().eq('movimentacao_id', req.id);
  await db.from('movimentacoes').delete().eq('id', req.id);
  if (mov.data_inicial) await recalcularQtdAtendimento(mov.atendimento_id);
  return { ok: true };
}

/* ---------- vídeos / tutoriais (aba visível pra todo mundo, admin cadastra) ---------- */
function videoParaApi(v: any) {
  return {
    id: v.id, titulo: v.titulo, descricao: v.descricao || '', urlYoutube: v.url_youtube,
    cliente: v.cliente || '', modulo: v.modulo || '', visivelPerfis: v.visivel_perfis || [],
    ordem: v.ordem || 0, criadoPor: v.criado_por || '', empresaId: v.empresa_id || '',
    visualizacoes: v.visualizacoes || 0,
  };
}

async function acaoListarVideos(req: any) {
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };

  let query = db.from('videos_tutoriais').select('*').order('ordem').order('criado_em');
  if (req.empresaId) query = query.eq('empresa_id', req.empresaId);
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  let videos = data || [];

  // admin vê tudo (pra gerenciar); os outros perfis só o que foi
  // liberado pra eles — e, no caso de usuário, só o que é "Todos" ou
  // do próprio cliente (atendente não tem cliente fixo, então não
  // filtra por cliente pra esse perfil)
  if (!ehAdminEfetivo(conta)) {
    videos = videos.filter((v: any) => (v.visivel_perfis || []).includes(conta.perfil));
    if (conta.perfil === 'USUARIO') {
      let nomeCliente = '';
      if (conta.cliente_id) {
        const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
        nomeCliente = clienteInfo ? clienteInfo.nome : '';
      }
      videos = videos.filter((v: any) => !v.cliente || v.cliente === nomeCliente);
    }
  }

  return { ok: true, videos: videos.map(videoParaApi) };
}

async function acaoCriarVideo(req: any) {
  if (!(await podeAgir(req.contaId, 'videos', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar vídeos.' };
  if (!req.titulo || !req.urlYoutube) return { ok: false, erro: 'Preencha o título e o link do YouTube.' };
  if (!req.empresaId) return { ok: false, erro: 'Escolha uma empresa antes de cadastrar um vídeo.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro = {
    id: gerarId(), titulo: req.titulo, descricao: req.descricao || '', url_youtube: req.urlYoutube,
    cliente: req.cliente || null, modulo: req.modulo || null,
    visivel_perfis: (req.visivelPerfis && req.visivelPerfis.length > 0) ? req.visivelPerfis : ['ATENDENTE', 'USUARIO'],
    ordem: Number(req.ordem) || 0, criado_por: conta ? conta.nome : '', empresa_id: req.empresaId,
  };
  const { error } = await db.from('videos_tutoriais').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, id: registro.id };
}

async function acaoAtualizarVideo(req: any) {
  if (!(await podeAgir(req.contaId, 'videos', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar vídeos.' };
  if (!req.id) return { ok: false, erro: 'Vídeo não informado.' };
  const atualizado: any = {};
  if (req.titulo !== undefined) atualizado.titulo = req.titulo;
  if (req.descricao !== undefined) atualizado.descricao = req.descricao;
  if (req.urlYoutube !== undefined) atualizado.url_youtube = req.urlYoutube;
  if (req.cliente !== undefined) atualizado.cliente = req.cliente || null;
  if (req.modulo !== undefined) atualizado.modulo = req.modulo || null;
  if (req.visivelPerfis !== undefined) atualizado.visivel_perfis = req.visivelPerfis;
  if (req.ordem !== undefined) atualizado.ordem = Number(req.ordem) || 0;
  const { error } = await db.from('videos_tutoriais').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverVideo(req: any) {
  if (!(await podeAgir(req.contaId, 'videos', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover vídeos.' };
  await db.from('videos_tutoriais').delete().eq('id', req.id);
  return { ok: true };
}

// contador de visualizações — incrementado quando o vídeo vira o destaque
// no player do front (sem exigir login de perfil específico: qualquer
// conta que já pôde listar o vídeo pode contar como visualização dele)
async function acaoRegistrarVisualizacaoVideo(req: any) {
  if (!req.videoId) return { ok: false, erro: 'Vídeo não informado.' };
  const { data: video } = await db.from('videos_tutoriais').select('visualizacoes').eq('id', req.videoId).maybeSingle();
  if (!video) return { ok: false, erro: 'Vídeo não encontrado.' };
  const visualizacoes = (video.visualizacoes || 0) + 1;
  const { error } = await db.from('videos_tutoriais').update({ visualizacoes }).eq('id', req.videoId);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, visualizacoes };
}

/* ---------- comentários de vídeo ---------- */
async function contaPodeVerVideo(conta: any, video: any): Promise<boolean> {
  if (ehAdminEfetivo(conta)) return true;
  if (!(video.visivel_perfis || []).includes(conta.perfil)) return false;
  if (conta.perfil === 'USUARIO' && video.cliente) {
    if (!conta.cliente_id) return false;
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo || clienteInfo.nome !== video.cliente) return false;
  }
  return true;
}

function comentarioVideoParaApi(c: any) {
  return { id: c.id, videoId: c.video_id, autorNome: c.autor_nome, autorPerfil: c.autor_perfil, texto: c.texto, criadoEm: c.criado_em };
}

async function acaoListarComentariosVideo(req: any) {
  if (!req.videoId) return { ok: false, erro: 'Vídeo não informado.' };
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  const { data: video } = await db.from('videos_tutoriais').select('*').eq('id', req.videoId).maybeSingle();
  if (!video) return { ok: false, erro: 'Vídeo não encontrado.' };
  if (!(await contaPodeVerVideo(conta, video))) return { ok: false, erro: 'Sem acesso a esse vídeo.' };

  const { data, error } = await db.from('video_comentarios').select('*').eq('video_id', req.videoId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, comentarios: (data || []).map(comentarioVideoParaApi) };
}

async function acaoCriarComentarioVideo(req: any) {
  if (!req.videoId || !String(req.texto || '').trim()) return { ok: false, erro: 'Escreva um comentário.' };
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  const { data: video } = await db.from('videos_tutoriais').select('*').eq('id', req.videoId).maybeSingle();
  if (!video) return { ok: false, erro: 'Vídeo não encontrado.' };
  if (!(await contaPodeVerVideo(conta, video))) return { ok: false, erro: 'Sem acesso a esse vídeo.' };

  const registro = { id: gerarId(), video_id: req.videoId, autor_nome: conta.nome, autor_perfil: conta.perfil, texto: String(req.texto).trim() };
  const { error } = await db.from('video_comentarios').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, id: registro.id };
}

async function acaoRemoverComentarioVideo(req: any) {
  if (!req.id) return { ok: false, erro: 'Comentário não informado.' };
  const { data: comentario } = await db.from('video_comentarios').select('*').eq('id', req.id).maybeSingle();
  if (!comentario) return { ok: false, erro: 'Comentário não encontrado.' };
  const { data: conta } = await db.from('contas').select('nome,perfil,eh_administrador').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  if (!ehAdminEfetivo(conta) && conta.nome !== comentario.autor_nome) return { ok: false, erro: 'Você só pode apagar seus próprios comentários.' };
  await db.from('video_comentarios').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- vínculo entre atendimento e vídeos/tutoriais ---------- */
// não repete a checagem de visibilidade do vídeo (contaPodeVerVideo) aqui —
// mesma lógica já usada em "vinculos" entre chamados: quem já tem acesso ao
// atendimento (checado no front antes de chegar aqui) pode ver/gerenciar o
// que está vinculado a ele
async function acaoListarVideosDoAtendimento(req: any) {
  if (!req.atendimentoId) return { ok: false, erro: 'Atendimento não informado.' };
  const { data: vinculos, error } = await db.from('atendimento_videos').select('id,video_id').eq('atendimento_id', req.atendimentoId);
  if (error) return { ok: false, erro: error.message };
  if (!vinculos || vinculos.length === 0) return { ok: true, videos: [] };

  const videoIds = vinculos.map((v: any) => v.video_id);
  const { data: videos, error: erroVideos } = await db.from('videos_tutoriais').select('*').in('id', videoIds);
  if (erroVideos) return { ok: false, erro: erroVideos.message };
  const videosPorId: Record<string, any> = {};
  (videos || []).forEach((v: any) => { videosPorId[v.id] = v; });

  return {
    ok: true,
    videos: vinculos
      .filter((v: any) => videosPorId[v.video_id])
      .map((v: any) => ({ vinculoId: v.id, ...videoParaApi(videosPorId[v.video_id]) })),
  };
}

async function acaoVincularVideoAtendimento(req: any) {
  if (!req.atendimentoId || !req.videoId) return { ok: false, erro: 'Selecione um vídeo.' };
  const { data: existente, error: erroSelect } = await db.from('atendimento_videos').select('id')
    .eq('atendimento_id', req.atendimentoId).eq('video_id', req.videoId).maybeSingle();
  if (erroSelect) return { ok: false, erro: erroSelect.message };
  if (existente) return { ok: false, erro: 'Esse vídeo já está vinculado a este atendimento.' };

  const { error } = await db.from('atendimento_videos').insert({ id: gerarId(), atendimento_id: req.atendimentoId, video_id: req.videoId });
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoDesvincularVideoAtendimento(req: any) {
  if (!req.id) return { ok: false, erro: 'Vínculo não informado.' };
  await db.from('atendimento_videos').delete().eq('id', req.id);
  return { ok: true };
}

async function acaoSalvarInscricaoPush(req: any) {
  if (!req.contaId || !req.endpoint || !req.p256dh || !req.auth) return { ok: false, erro: 'Dados de inscrição incompletos.' };
  const { error } = await db.from('push_inscricoes').upsert(
    { id: gerarId(), conta_id: req.contaId, endpoint: req.endpoint, p256dh: req.p256dh, auth: req.auth },
    { onConflict: 'endpoint' }
  );
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverInscricaoPush(req: any) {
  if (req.endpoint) await db.from('push_inscricoes').delete().eq('endpoint', req.endpoint);
  return { ok: true };
}

// token de push nativo (FCM) do app Android — mesma ideia da inscrição web
// acima, mas guardado à parte porque não tem p256dh/auth, só o token
async function acaoSalvarTokenFcm(req: any) {
  if (!req.contaId || !req.token) return { ok: false, erro: 'Dados de inscrição incompletos.' };
  const { error } = await db.from('push_fcm_tokens').upsert(
    { id: gerarId(), conta_id: req.contaId, token: req.token },
    { onConflict: 'token' }
  );
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverTokenFcm(req: any) {
  if (req.token) await db.from('push_fcm_tokens').delete().eq('token', req.token);
  return { ok: true };
}

/* ---------- relatórios salvos/publicados ---------- */
// admin vê todos os que ele mesmo pode gerenciar; os demais perfis só veem
// os publicados em que o próprio perfil está na lista de "visivel_perfis"
async function acaoListarRelatoriosSalvos(req: any) {
  const { data: conta } = await db.from('contas').select('perfil,eh_administrador').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };

  let query = db.from('relatorios_salvos').select('*').order('nome');
  if (!ehAdminEfetivo(conta)) {
    query = query.eq('publicado', true).contains('visivel_perfis', JSON.stringify([conta.perfil]));
  }
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  return {
    ok: true,
    relatorios: (data || []).map((r: any) => ({
      id: r.id, nome: r.nome, config: r.config, visivelPerfis: r.visivel_perfis,
      publicado: r.publicado, criadoPor: r.criado_por,
    })),
  };
}

async function acaoSalvarRelatorio(req: any) {
  const campo = req.id ? 'editar' : 'inserir';
  if (!(await podeAgir(req.contaId, 'construtor_relatorios', campo))) return { ok: false, erro: 'Você não tem permissão para criar/editar relatórios.' };
  const { data: conta } = await db.from('contas').select('perfil,nome,eh_administrador').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  if (!req.nome) return { ok: false, erro: 'Dê um nome ao relatório.' };

  const registro = {
    nome: req.nome,
    config: req.config || {},
    visivel_perfis: req.visivelPerfis || ['ADMIN'],
    publicado: !!req.publicado,
    criado_por: conta.nome,
    atualizado_em: new Date().toISOString(),
  };

  if (req.id) {
    const { error } = await db.from('relatorios_salvos').update(registro).eq('id', req.id);
    if (error) return { ok: false, erro: error.message };
    return { ok: true, id: req.id };
  } else {
    const id = gerarId();
    const { error } = await db.from('relatorios_salvos').insert({ id, ...registro });
    if (error) return { ok: false, erro: error.message };
    return { ok: true, id };
  }
}

async function acaoRemoverRelatorio(req: any) {
  if (!(await podeAgir(req.contaId, 'construtor_relatorios', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover relatórios.' };
  await db.from('relatorios_salvos').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- financeiro (lançamentos/faturas por cliente+mês) ---------- */

// admin (ou atendente-administrador) sempre pode; senão, checa se algum
// Perfil de Acesso vinculado à conta libera o campo pedido (visualizar/
// editar/excluir/inserir) pro menu (ou submenu, "menu.submenu") informado.
// "padrao" é o que vale quando a conta não tem NENHUM Perfil de Acesso
// vinculado — mesma regra do "menuVisivel" do frontend: sem perfil
// configurado, cai no comportamento de sempre (padrao); com pelo menos um
// perfil vinculado, vale só o que ele libera de verdade (allow-list, ignora
// o padrao). Isso é o que garante que contas que nunca tiveram um Perfil de
// Acesso configurado continuem funcionando exatamente como já funcionavam.
async function podeAgir(contaId: string, menu: string, campo: 'visualizar' | 'editar' | 'excluir' | 'inserir', padrao = false): Promise<boolean> {
  const { data: conta } = await db.from('contas').select('perfil,eh_administrador').eq('id', contaId).maybeSingle();
  if (ehAdminEfetivo(conta)) return true;
  if (!conta) return false;
  const { data: vinculos } = await db.from('conta_perfis_acesso').select('perfil_id').eq('conta_id', contaId);
  const perfilIds = (vinculos || []).map((v: any) => v.perfil_id);
  if (perfilIds.length === 0) return padrao;
  const { data: permissoes } = await db.from('perfil_acesso_permissoes').select('*').in('perfil_id', perfilIds).eq('menu', menu);
  return (permissoes || []).some((p: any) => !!p[campo]);
}
// mesma regra do painelAcessivel() do app.js: admin sempre pode; senão é a
// união dos painéis liberados DIRETO pra conta (conta_paineis) com os
// liberados por algum perfil vinculado (perfil_acesso_paineis) — união
// vazia = sem restrição nenhuma configurada ainda, mantém compatível com
// quem nunca usou essa liberação (mostra tudo, igual sempre foi)
async function painelAcessivel(contaId: string, painelId: string): Promise<boolean> {
  const { data: conta } = await db.from('contas').select('perfil,eh_administrador').eq('id', contaId).maybeSingle();
  if (ehAdminEfetivo(conta)) return true;
  const [{ data: direto }, { data: vinculos }] = await Promise.all([
    db.from('conta_paineis').select('painel_id').eq('conta_id', contaId),
    db.from('conta_perfis_acesso').select('perfil_id').eq('conta_id', contaId),
  ]);
  const idsConta = (direto || []).map((d: any) => d.painel_id);
  const perfilIds = (vinculos || []).map((v: any) => v.perfil_id);
  let idsPerfis: string[] = [];
  if (perfilIds.length > 0) {
    const { data: viaPerfil } = await db.from('perfil_acesso_paineis').select('painel_id').in('perfil_id', perfilIds);
    idsPerfis = (viaPerfil || []).map((v: any) => v.painel_id);
  }
  const todos = [...idsConta, ...idsPerfis];
  if (todos.length === 0) return true;
  return todos.includes(painelId);
}

// "YYYY-MM-DD" -> "MM/AAAA", mesmo formato usado em atendimentos.mes
function mesFromDataIso(dataIso: string): string {
  const partes = String(dataIso || '').split('-');
  if (partes.length < 2) return '';
  return `${partes[1]}/${partes[0]}`;
}

// soma "n" meses a uma data "YYYY-MM-DD", mantendo o DIA fixo — se o mês de
// destino não tiver esse dia (ex.: dia 31 caindo em abril), usa o último
// dia daquele mês em vez de estourar pro mês seguinte (evita o
// comportamento padrão do JS Date de "rolar" a data)
function somarMeses(dataIso: string, n: number): string {
  const partes = String(dataIso || '').split('-').map(Number);
  const [ano, mes, dia] = partes;
  if (!ano || !mes || !dia) return '';
  const totalMeses = (mes - 1) + n;
  const novoAno = ano + Math.floor(totalMeses / 12);
  const novoMes = (((totalMeses % 12) + 12) % 12) + 1;
  const ultimoDiaDoMes = new Date(novoAno, novoMes, 0).getDate();
  const novoDia = Math.min(dia, ultimoDiaDoMes);
  return `${novoAno}-${String(novoMes).padStart(2, '0')}-${String(novoDia).padStart(2, '0')}`;
}

// "tipo" (RECEITA/DESPESA) faz essa mesma tabela cobrir tanto Contas a
// Receber (comportamento de sempre) quanto Contas a Pagar. O campo
// "cliente" não foi renomeado pra "cliente/fornecedor" pra não quebrar a
// migração idempotente do schema.sql — num lançamento DESPESA ele guarda
// o nome do FORNECEDOR.
function lancamentoParaApi(l: any) {
  return {
    id: l.id, tipo: l.tipo || 'RECEITA', cliente: l.cliente, mesReferencia: l.mes_referencia, valorTotal: Number(l.valor_total),
    atendimentoIds: l.atendimento_ids || [], categoria: l.categoria || '',
    dataEmissao: l.data_emissao || '', dataVencimento: l.data_vencimento || '',
    dataBaixa: l.data_baixa || '', dataPrevisaoBaixa: l.data_previsao_baixa || '',
    numeroNotaFiscal: l.numero_nota_fiscal || '', status: l.status, historico: l.historico || '',
    criadoPor: l.criado_por || '', empresaId: l.empresa_id || '',
  };
}

async function acaoListarLancamentos(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lista', 'visualizar'))) return { ok: false, erro: 'Você não tem permissão para acessar o financeiro.' };
  let query = db.from('lancamentos_financeiros').select('*').order('mes_referencia', { ascending: false }).order('criado_em', { ascending: false });
  if (req.empresaId) query = query.eq('empresa_id', req.empresaId);
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  return { ok: true, lancamentos: (data || []).map(lancamentoParaApi) };
}

async function acaoCriarLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lancar', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para criar lançamentos.' };
  const tipo = req.tipo === 'DESPESA' ? 'DESPESA' : 'RECEITA';
  if (!req.cliente) return { ok: false, erro: tipo === 'DESPESA' ? 'Informe o fornecedor.' : 'Cliente é obrigatório.' };
  if (tipo === 'DESPESA' && (!Number(req.valorTotal) || Number(req.valorTotal) <= 0)) return { ok: false, erro: 'Informe o valor da conta a pagar.' };
  if (!req.empresaId) return { ok: false, erro: 'Escolha uma empresa antes de criar o lançamento.' };
  // mês de referência é central pra Contas a Receber (agrupa os
  // atendimentos do período); numa Conta a Pagar ele só serve pros
  // filtros/relatórios existentes continuarem funcionando, então é
  // calculado sozinho a partir da emissão/vencimento se não vier
  let mesReferencia = req.mesReferencia;
  if (!mesReferencia) {
    const dataBase = req.dataEmissao || req.dataVencimento;
    if (tipo === 'DESPESA' && dataBase) mesReferencia = mesFromDataIso(dataBase);
  }
  if (!mesReferencia) return { ok: false, erro: 'Mês de referência é obrigatório.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro = {
    id: gerarId(), tipo, cliente: req.cliente, mes_referencia: mesReferencia,
    valor_total: Number(req.valorTotal) || 0, atendimento_ids: req.atendimentoIds || [],
    categoria: req.categoria || '', data_emissao: req.dataEmissao || '',
    // sem Previsão de Baixa informada, assume a própria data de vencimento
    data_vencimento: req.dataVencimento || '', data_previsao_baixa: req.dataPrevisaoBaixa || req.dataVencimento || '',
    numero_nota_fiscal: req.numeroNotaFiscal || '',
    historico: req.historico || '', status: 'ABERTO', criado_por: conta ? conta.nome : '',
    empresa_id: req.empresaId,
  };
  const { error } = await db.from('lancamentos_financeiros').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, id: registro.id };
}

async function acaoAtualizarLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lista', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar lançamentos.' };
  if (!req.id) return { ok: false, erro: 'Lançamento não informado.' };
  const atualizado: any = { atualizado_em: new Date().toISOString() };
  if (req.cliente !== undefined) atualizado.cliente = req.cliente;
  if (req.categoria !== undefined) atualizado.categoria = req.categoria;
  if (req.valorTotal !== undefined) atualizado.valor_total = Number(req.valorTotal) || 0;
  if (req.dataEmissao !== undefined) atualizado.data_emissao = req.dataEmissao;
  if (req.dataVencimento !== undefined) atualizado.data_vencimento = req.dataVencimento;
  if (req.dataPrevisaoBaixa !== undefined) atualizado.data_previsao_baixa = req.dataPrevisaoBaixa;
  if (req.numeroNotaFiscal !== undefined) atualizado.numero_nota_fiscal = req.numeroNotaFiscal;
  if (req.historico !== undefined) atualizado.historico = req.historico;
  const { error } = await db.from('lancamentos_financeiros').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

// duplica um lançamento "quantidade" vezes — cada cópia mantém o mesmo
// dia de vencimento (e de emissão, se houver), só avançando mês/ano; útil
// pra lançar de uma vez várias parcelas de algo recorrente (aluguel,
// assinatura...). As cópias sempre nascem em ABERTO, sem baixa nem nº de
// documento (cada mês tem o seu próprio boleto/NF).
async function acaoDuplicarLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lancar', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para criar lançamentos.' };
  if (!req.id) return { ok: false, erro: 'Lançamento não informado.' };
  const quantidade = Math.max(1, Math.min(36, parseInt(req.quantidade, 10) || 1));
  const { data: original } = await db.from('lancamentos_financeiros').select('*').eq('id', req.id).maybeSingle();
  if (!original) return { ok: false, erro: 'Lançamento não encontrado.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const novos = [];
  for (let i = 1; i <= quantidade; i++) {
    const novoVencimento = somarMeses(original.data_vencimento, i);
    const novaEmissao = original.data_emissao ? somarMeses(original.data_emissao, i) : '';
    novos.push({
      id: gerarId(), tipo: original.tipo, cliente: original.cliente,
      mes_referencia: novoVencimento ? mesFromDataIso(novoVencimento) : original.mes_referencia,
      valor_total: original.valor_total, atendimento_ids: [], categoria: original.categoria || '',
      data_emissao: novaEmissao, data_vencimento: novoVencimento || original.data_vencimento,
      numero_nota_fiscal: '', status: 'ABERTO', historico: original.historico || '',
      criado_por: conta ? conta.nome : '', empresa_id: original.empresa_id,
    });
  }
  const { error } = await db.from('lancamentos_financeiros').insert(novos);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, quantidade: novos.length };
}

async function acaoBaixarLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lista', 'editar'))) return { ok: false, erro: 'Você não tem permissão para dar baixa em lançamentos.' };
  if (!req.id || !req.dataBaixa) return { ok: false, erro: 'Informe a data de baixa.' };
  const { error } = await db.from('lancamentos_financeiros').update({
    status: 'BAIXADO', data_baixa: req.dataBaixa, atualizado_em: new Date().toISOString(),
  }).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

// baixa em massa (via seleção na tabela de Lançamentos) — mesmo padrão de
// acaoAlterarStatusEmMassa: lê os selecionados, ignora quem não está mais
// ABERTO (já baixado/cancelado), aplica um por um e conta quantos deram certo
async function acaoBaixarLancamentosEmMassa(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lista', 'editar'))) return { ok: false, erro: 'Você não tem permissão para dar baixa em lançamentos.' };
  const ids: string[] = Array.isArray(req.ids) ? req.ids : [];
  if (ids.length === 0) return { ok: false, erro: 'Nenhum lançamento selecionado.' };
  if (!req.dataBaixa) return { ok: false, erro: 'Informe a data de baixa.' };

  const { data: atuais, error: erroSelect } = await db.from('lancamentos_financeiros').select('id,status').in('id', ids);
  if (erroSelect) return { ok: false, erro: 'Erro ao ler lançamentos: ' + erroSelect.message };

  let atualizados = 0;
  for (const l of atuais || []) {
    if (l.status !== 'ABERTO') continue;
    const { error } = await db.from('lancamentos_financeiros').update({
      status: 'BAIXADO', data_baixa: req.dataBaixa, atualizado_em: new Date().toISOString(),
    }).eq('id', l.id);
    if (!error) atualizados++;
  }
  return { ok: true, total: ids.length, atualizados };
}

async function acaoCancelarLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lista', 'editar'))) return { ok: false, erro: 'Você não tem permissão para cancelar lançamentos.' };
  const { error } = await db.from('lancamentos_financeiros').update({
    status: 'CANCELADO', atualizado_em: new Date().toISOString(),
  }).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.lista', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover lançamentos.' };
  await db.from('lancamentos_financeiros').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- notas fiscais importadas (via XML) ---------- */
function notaParaApi(n: any) {
  return {
    id: n.id, numeroNota: n.numero_nota || '', codigoVerificacao: n.codigo_verificacao || '',
    dataEmissao: n.data_emissao || '', cliente: n.cliente || '', clienteId: n.cliente_id || null,
    cnpjCpfTomador: n.cnpj_cpf_tomador || '',
    valorServicos: Number(n.valor_servicos) || 0, valorIss: Number(n.valor_iss) || 0,
    valorLiquido: Number(n.valor_liquido) || 0, discriminacao: n.discriminacao || '',
    lancamentoGeradoId: n.lancamento_gerado_id || null, importadoPor: n.importado_por || '',
    xmlOriginal: n.xml_original || '', empresaId: n.empresa_id || '',
  };
}

async function acaoImportarNotaFiscal(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.importar', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para importar notas fiscais.' };
  if (!req.empresaId) return { ok: false, erro: 'Escolha uma empresa antes de importar a nota fiscal.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();

  // tenta casar o CNPJ do tomador (que veio no XML) com um cliente já
  // cadastrado da MESMA empresa — se achar, usa o nome oficial do
  // cadastro e vincula o id; comparação ignora pontuação, já que CNPJ
  // pode estar formatado de jeitos diferentes em cada lugar
  const soDigitos = (s: string) => String(s || '').replace(/\D/g, '');
  let clienteId: string | null = null;
  let nomeCliente = req.cliente || '';
  const cnpjTomador = soDigitos(req.cnpjCpfTomador);
  if (cnpjTomador) {
    const { data: clientesList } = await db.from('clientes').select('id,nome,cnpj').eq('empresa_id', req.empresaId);
    const encontrado = (clientesList || []).find((c: any) => soDigitos(c.cnpj) && soDigitos(c.cnpj) === cnpjTomador);
    if (encontrado) { clienteId = encontrado.id; nomeCliente = encontrado.nome; }
  }

  const registro = {
    id: gerarId(),
    numero_nota: req.numeroNota || '', codigo_verificacao: req.codigoVerificacao || '',
    data_emissao: req.dataEmissao || '', cliente: nomeCliente, cliente_id: clienteId,
    cnpj_cpf_tomador: req.cnpjCpfTomador || '',
    valor_servicos: Number(req.valorServicos) || 0, valor_iss: Number(req.valorIss) || 0,
    valor_liquido: Number(req.valorLiquido) || 0, discriminacao: req.discriminacao || '',
    xml_original: req.xmlOriginal || '', importado_por: conta ? conta.nome : '', empresa_id: req.empresaId,
  };
  const { error } = await db.from('notas_fiscais_importadas').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, id: registro.id, clienteEncontrado: !!clienteId };
}

async function acaoListarNotasImportadas(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.importar', 'visualizar'))) return { ok: false, erro: 'Você não tem permissão para acessar o financeiro.' };
  let query = db.from('notas_fiscais_importadas').select('*').order('importado_em', { ascending: false });
  if (req.empresaId) query = query.eq('empresa_id', req.empresaId);
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  return { ok: true, notas: (data || []).map(notaParaApi) };
}

async function acaoRemoverNotaImportada(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.importar', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover notas importadas.' };
  await db.from('notas_fiscais_importadas').delete().eq('id', req.id);
  return { ok: true };
}

async function acaoVincularNotaLancamento(req: any) {
  if (!(await podeAgir(req.contaId, 'financeiro.importar', 'editar'))) return { ok: false, erro: 'Você não tem permissão para fazer essa ação.' };
  const { error } = await db.from('notas_fiscais_importadas').update({ lancamento_gerado_id: req.lancamentoId }).eq('id', req.notaId);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

/* ---------- agenda (agendamentos de visitas/atendimentos) ---------- */
function agendamentoParaApi(a: any) {
  return {
    id: a.id, titulo: a.titulo, descricao: a.descricao || '', cliente: a.cliente || '',
    atendente: a.atendente || '', data: a.data, horaInicio: a.hora_inicio, horaFim: a.hora_fim,
    cor: a.cor || '', criadoPor: a.criado_por || '',
  };
}

async function podeGerenciarAgenda(contaId: string) {
  const { data: conta } = await db.from('contas').select('perfil').eq('id', contaId).maybeSingle();
  return !!(conta && (conta.perfil === 'ADMIN' || conta.perfil === 'ATENDENTE'));
}

async function acaoListarAgendamentos(req: any) {
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };

  let query = db.from('agendamentos').select('*').order('data', { ascending: true }).order('hora_inicio', { ascending: true });
  if (conta.perfil === 'ATENDENTE') {
    query = query.eq('atendente', conta.nome);
  } else if (conta.perfil === 'USUARIO') {
    // usuário comum não vê agenda — só o "administrador do cliente" vê a
    // do próprio cliente
    if (!conta.admin_cliente || !conta.cliente_id) return { ok: true, agendamentos: [] };
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo) return { ok: true, agendamentos: [] };
    query = query.eq('cliente', clienteInfo.nome);
  }
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  return { ok: true, agendamentos: (data || []).map(agendamentoParaApi) };
}

async function acaoCriarAgendamento(req: any) {
  if (!(await podeGerenciarAgenda(req.contaId))) return { ok: false, erro: 'Sem permissão pra criar agendamento.' };
  if (!req.titulo || !req.data || !req.horaInicio || !req.horaFim) return { ok: false, erro: 'Preencha título, data e horário.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro = {
    id: gerarId(), titulo: req.titulo, descricao: req.descricao || '', cliente: req.cliente || '',
    atendente: req.atendente || (conta ? conta.nome : ''), data: req.data,
    hora_inicio: req.horaInicio, hora_fim: req.horaFim, cor: req.cor || null, criado_por: conta ? conta.nome : '',
  };
  const { error } = await db.from('agendamentos').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, id: registro.id };
}

async function acaoAtualizarAgendamento(req: any) {
  if (!(await podeGerenciarAgenda(req.contaId))) return { ok: false, erro: 'Sem permissão pra editar agendamento.' };
  if (!req.id) return { ok: false, erro: 'Agendamento não informado.' };
  const atualizado: any = { atualizado_em: new Date().toISOString() };
  if (req.titulo !== undefined) atualizado.titulo = req.titulo;
  if (req.descricao !== undefined) atualizado.descricao = req.descricao;
  if (req.cliente !== undefined) atualizado.cliente = req.cliente;
  if (req.atendente !== undefined) atualizado.atendente = req.atendente;
  if (req.data !== undefined) atualizado.data = req.data;
  if (req.horaInicio !== undefined) atualizado.hora_inicio = req.horaInicio;
  if (req.horaFim !== undefined) atualizado.hora_fim = req.horaFim;
  if (req.cor !== undefined) atualizado.cor = req.cor || null;
  const { error } = await db.from('agendamentos').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverAgendamento(req: any) {
  if (!(await podeGerenciarAgenda(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover agendamento.' };
  await db.from('agendamentos').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- atividades (tarefas internas — soltas, vinculadas a um ou mais
   atendimentos e/ou aparecendo na Agenda, cada uma independente das outras) ---------- */
function atividadeParaApi(a: any, atendimentoIds: string[] = []) {
  return {
    id: a.id, titulo: a.titulo, descricao: a.descricao || '', tipo: a.tipo || 'TAREFA',
    responsavel: a.responsavel || '', status: a.status || 'PENDENTE',
    atendimentoIds, naAgenda: !!a.na_agenda,
    data: a.data || '', dataEntrega: a.data_entrega || '',
    diaInteiro: !!a.dia_inteiro, horaInicio: a.hora_inicio || '', horaFim: a.hora_fim || '',
    repeticao: a.repeticao || 'NENHUMA', repetirAte: a.repetir_ate || '', serieId: a.serie_id || '',
    criadoPor: a.criado_por || '', criadoEm: a.criado_em, concluidoEm: a.concluido_em || '',
    empresaId: a.empresa_id || '',
  };
}

async function podeGerenciarAtividade(contaId: string) {
  const { data: conta } = await db.from('contas').select('perfil').eq('id', contaId).maybeSingle();
  return !!(conta && (conta.perfil === 'ADMIN' || conta.perfil === 'ATENDENTE'));
}

// mapa atividade_id -> [atendimento_id, ...], pra não fazer uma query por
// atividade (a lista inteira busca de uma vez só)
async function atendimentoIdsPorAtividade(atividadeIds: string[]): Promise<Record<string, string[]>> {
  if (atividadeIds.length === 0) return {};
  const { data } = await db.from('atividade_atendimentos').select('atividade_id,atendimento_id').in('atividade_id', atividadeIds);
  const mapa: Record<string, string[]> = {};
  (data || []).forEach((v: any) => { (mapa[v.atividade_id] = mapa[v.atividade_id] || []).push(v.atendimento_id); });
  return mapa;
}

function validarCamposAtividade(req: any) {
  if (!req.titulo || !String(req.titulo).trim()) return 'Preencha o título.';
  if (req.naAgenda) {
    if (!req.data) return 'Preencha a data pra colocar na Agenda.';
    if (!req.diaInteiro && (!req.horaInicio || !req.horaFim)) return 'Preencha o horário pra colocar na Agenda (ou marque "dia inteiro").';
  }
  if (req.repeticao && req.repeticao !== 'NENHUMA') {
    if (!req.data) return 'Preencha a data pra repetir a atividade.';
    if (!req.repetirAte) return 'Preencha até quando repetir.';
    if (String(req.repetirAte) < String(req.data)) return '"Repetir até" precisa ser depois da data.';
  }
  return null;
}

const REPETICOES_VALIDAS = new Set(['NENHUMA', 'DIARIA', 'SEMANAL', 'MENSAL']);
// datas das ocorrências SEGUINTES à primeira (essa já é a própria linha
// criada por fora) — limitado a 365 pra nunca gerar uma quantidade de
// linhas fora de controle (ex: diária esquecida sem data final perto)
function proximasOcorrencias(dataInicial: string, repeticao: string, repetirAte: string): string[] {
  const LIMITE = 365;
  const datas: string[] = [];
  const atual = new Date(`${dataInicial}T00:00:00`);
  const fim = new Date(`${repetirAte}T00:00:00`);
  for (let i = 0; i < LIMITE; i++) {
    if (repeticao === 'DIARIA') atual.setDate(atual.getDate() + 1);
    else if (repeticao === 'SEMANAL') atual.setDate(atual.getDate() + 7);
    else if (repeticao === 'MENSAL') atual.setMonth(atual.getMonth() + 1);
    else break;
    if (atual > fim) break;
    datas.push(atual.toISOString().slice(0, 10));
  }
  return datas;
}

async function acaoListarAtividades(req: any) {
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  // tarefa interna da equipe — usuário comum não acessa; o administrador do
  // cliente é uma exceção (igual atendimentos/agendamentos), só que filtrado
  // mais abaixo pras atividades ligadas a atendimentos do próprio cliente
  if (conta.perfil === 'USUARIO' && !(conta.admin_cliente && conta.cliente_id)) return { ok: true, atividades: [] };

  let query = db.from('atividades').select('*').order('data', { ascending: true }).order('criado_em', { ascending: false });
  if (req.empresaId) query = query.eq('empresa_id', req.empresaId);
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  let atividades = data || [];
  // atendente só vê as que é responsável ou que ele mesmo criou (senão uma
  // atividade que ele cria pra outro colega "some" da própria lista dele);
  // admin vê tudo
  if (conta.perfil === 'ATENDENTE') {
    atividades = atividades.filter((a: any) => a.responsavel === conta.nome || a.criado_por === conta.nome);
  }
  const mapaVinculos = await atendimentoIdsPorAtividade(atividades.map((a: any) => a.id));

  // administrador do cliente só vê as atividades ligadas a algum atendimento
  // do seu próprio cliente (atividade sem nenhum atendimento vinculado nunca
  // aparece pra ele — não tem como saber de quem é)
  if (conta.perfil === 'USUARIO') {
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo) return { ok: true, atividades: [] };
    const idsAtendimentosVinculados = [...new Set(Object.values(mapaVinculos).flat())] as string[];
    const { data: atendimentosVinculados } = idsAtendimentosVinculados.length
      ? await db.from('atendimentos').select('id,cliente').in('id', idsAtendimentosVinculados)
      : { data: [] as any[] };
    const idsAtendimentosDoCliente = new Set((atendimentosVinculados || []).filter((a: any) => a.cliente === clienteInfo.nome).map((a: any) => a.id));
    atividades = atividades.filter((a: any) => (mapaVinculos[a.id] || []).some((atId: string) => idsAtendimentosDoCliente.has(atId)));
  }

  return { ok: true, atividades: atividades.map((a: any) => atividadeParaApi(a, mapaVinculos[a.id] || [])) };
}

async function acaoCriarAtividade(req: any) {
  if (!(await podeGerenciarAtividade(req.contaId))) return { ok: false, erro: 'Sem permissão pra criar atividades.' };
  const erroValidacao = validarCamposAtividade(req);
  if (erroValidacao) return { ok: false, erro: erroValidacao };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();

  const repeticao = REPETICOES_VALIDAS.has(req.repeticao) ? req.repeticao : 'NENHUMA';
  const idPrincipal = gerarId();
  const base = {
    titulo: req.titulo, descricao: req.descricao || '', tipo: req.tipo || 'TAREFA',
    responsavel: req.responsavel || (conta ? conta.nome : ''), status: req.status || 'PENDENTE',
    na_agenda: !!req.naAgenda, dia_inteiro: !!req.diaInteiro,
    hora_inicio: (req.naAgenda && !req.diaInteiro) ? req.horaInicio : null,
    hora_fim: (req.naAgenda && !req.diaInteiro) ? req.horaFim : null,
    criado_por: conta ? conta.nome : '', empresa_id: req.empresaId || null,
    repeticao, repetir_ate: repeticao !== 'NENHUMA' ? req.repetirAte : null,
    concluido_em: req.status === 'CONCLUIDA' ? new Date().toISOString() : null,
  };

  // diferença (em dias) entre Data e Data de entrega — preservada em cada
  // ocorrência da série, pra manter o mesmo prazo relativo em todas
  const offsetEntregaDias = (req.data && req.dataEntrega)
    ? Math.round((new Date(`${req.dataEntrega}T00:00:00`).getTime() - new Date(`${req.data}T00:00:00`).getTime()) / 86400000)
    : null;

  const datasOcorrencias = (repeticao !== 'NENHUMA' && req.data)
    ? [req.data, ...proximasOcorrencias(req.data, repeticao, req.repetirAte)]
    : [req.data || null];

  const registros = datasOcorrencias.map((data, i) => ({
    id: i === 0 ? idPrincipal : gerarId(),
    ...base,
    data,
    data_entrega: (data && offsetEntregaDias !== null)
      ? new Date(new Date(`${data}T00:00:00`).getTime() + offsetEntregaDias * 86400000).toISOString().slice(0, 10)
      : (i === 0 ? (req.dataEntrega || null) : null),
    serie_id: datasOcorrencias.length > 1 ? idPrincipal : null,
  }));

  const { error } = await db.from('atividades').insert(registros);
  if (error) return { ok: false, erro: error.message };

  const atendimentoIds = Array.isArray(req.atendimentoIds) ? req.atendimentoIds.filter(Boolean) : [];
  if (atendimentoIds.length > 0) {
    const vinculos = registros.flatMap((r) => atendimentoIds.map((atendimentoId: string) => ({ id: gerarId(), atividade_id: r.id, atendimento_id: atendimentoId })));
    await db.from('atividade_atendimentos').insert(vinculos);
  }

  return { ok: true, id: idPrincipal, ocorrenciasGeradas: registros.length };
}

async function acaoAtualizarAtividade(req: any) {
  if (!(await podeGerenciarAtividade(req.contaId))) return { ok: false, erro: 'Sem permissão pra editar atividades.' };
  if (!req.id) return { ok: false, erro: 'Atividade não informada.' };
  const erroValidacao = validarCamposAtividade(req);
  if (erroValidacao) return { ok: false, erro: erroValidacao };
  const { data: existente } = await db.from('atividades').select('status,concluido_em').eq('id', req.id).maybeSingle();
  if (!existente) return { ok: false, erro: 'Atividade não encontrada.' };

  const statusFinal = req.status || 'PENDENTE';
  let concluidoEm = existente.concluido_em;
  if (statusFinal === 'CONCLUIDA' && existente.status !== 'CONCLUIDA') concluidoEm = new Date().toISOString();
  else if (statusFinal !== 'CONCLUIDA') concluidoEm = null;

  // edição sempre mexe só nessa linha — não regenera nem propaga pra série
  // (repetição só se aplica na criação; cada ocorrência já gerada vira uma
  // atividade independente daqui pra frente)
  const atualizado = {
    titulo: req.titulo, descricao: req.descricao || '', tipo: req.tipo || 'TAREFA',
    responsavel: req.responsavel || '', status: statusFinal,
    na_agenda: !!req.naAgenda, dia_inteiro: !!req.diaInteiro,
    data: req.data || null, data_entrega: req.dataEntrega || null,
    hora_inicio: (req.naAgenda && !req.diaInteiro) ? req.horaInicio : null,
    hora_fim: (req.naAgenda && !req.diaInteiro) ? req.horaFim : null,
    concluido_em: concluidoEm,
  };
  const { error } = await db.from('atividades').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };

  // sincroniza os vínculos com atendimento — apaga tudo e recria (lista
  // curta, mais simples e mais seguro que calcular o diff)
  await db.from('atividade_atendimentos').delete().eq('atividade_id', req.id);
  const atendimentoIds = Array.isArray(req.atendimentoIds) ? req.atendimentoIds.filter(Boolean) : [];
  if (atendimentoIds.length > 0) {
    await db.from('atividade_atendimentos').insert(atendimentoIds.map((atendimentoId: string) => ({ id: gerarId(), atividade_id: req.id, atendimento_id: atendimentoId })));
  }

  return { ok: true };
}

// alternar concluída/pendente com um clique só (checklist), sem precisar
// abrir e reenviar o formulário inteiro
async function acaoAlternarConclusaoAtividade(req: any) {
  if (!(await podeGerenciarAtividade(req.contaId))) return { ok: false, erro: 'Sem permissão pra editar atividades.' };
  if (!req.id) return { ok: false, erro: 'Atividade não informada.' };
  const { data: existente } = await db.from('atividades').select('status').eq('id', req.id).maybeSingle();
  if (!existente) return { ok: false, erro: 'Atividade não encontrada.' };
  const novoStatus = existente.status === 'CONCLUIDA' ? 'PENDENTE' : 'CONCLUIDA';
  const { error } = await db.from('atividades')
    .update({ status: novoStatus, concluido_em: novoStatus === 'CONCLUIDA' ? new Date().toISOString() : null })
    .eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, status: novoStatus };
}

async function acaoRemoverAtividade(req: any) {
  if (!(await podeGerenciarAtividade(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover atividades.' };
  await db.from('atividades').delete().eq('id', req.id);
  return { ok: true };
}

// remove de uma vez todas as ocorrências geradas junto (mesmo serie_id) —
// diferente de acaoRemoverAtividade, que só tira essa ocorrência
async function acaoRemoverSerieAtividade(req: any) {
  if (!(await podeGerenciarAtividade(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover atividades.' };
  if (!req.serieId) return { ok: false, erro: 'Série não informada.' };
  await db.from('atividades').delete().eq('serie_id', req.serieId);
  return { ok: true };
}

/* ---------- anexos de atividade — tabela própria (atividade_anexos), não
   reaproveita "anexos" porque lá atendimento_id é obrigatório ---------- */
async function acaoListarAnexosAtividade(req: any) {
  if (!req.atividadeId) return { ok: false, erro: 'Atividade não informada.' };
  const { data, error } = await db.from('atividade_anexos').select('*').eq('atividade_id', req.atividadeId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, anexos: (data || []).map((a: any) => ({ id: a.id, atividadeId: a.atividade_id, nome: a.nome, url: a.url })) };
}

async function acaoAdicionarAnexoAtividade(req: any) {
  if (!req.atividadeId) return { ok: false, erro: 'Atividade não informada.' };
  try {
    const salvo = await salvarAnexo(req.base64, req.tipo, req.nome);
    const registro = { id: gerarId(), atividade_id: req.atividadeId, nome: salvo.nome, url: salvo.url };
    const { error } = await db.from('atividade_anexos').insert(registro);
    if (error) return { ok: false, erro: error.message };
    return { ok: true, anexo: { id: registro.id, atividadeId: req.atividadeId, nome: registro.nome, url: registro.url } };
  } catch (e) {
    return { ok: false, erro: 'Não foi possível enviar o anexo.' };
  }
}

async function acaoRemoverAnexoAtividade(req: any) {
  await db.from('atividade_anexos').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- projetos (gerenciamento de projetos: tarefas em árvore —
   sem limite de profundidade, ao contrário do item/subitem do orçamento —,
   Kanban e Gantt próprios, vínculo com cliente e atendimentos). Módulo
   independente, carregado sob demanda (listarProjetos/obterProjeto) — não
   entra no acaoDados/carregarTudo, mesmo padrão de Atividades/Orçamentos.
   Status da tarefa é um conjunto fixo (não é cadastro como o de
   atendimento) pra Kanban/Gantt sempre terem colunas/cores previsíveis. */
async function podeGerenciarProjeto(contaId: string) {
  const { data: conta } = await db.from('contas').select('perfil').eq('id', contaId).maybeSingle();
  return !!(conta && (conta.perfil === 'ADMIN' || conta.perfil === 'ATENDENTE'));
}

function projetoParaApi(p: any, extra: { tarefasTotal?: number; tarefasConcluidas?: number } = {}) {
  return {
    id: p.id, nome: p.nome, descricao: p.descricao || '', cliente: p.cliente || '',
    responsavel: p.responsavel || '', status: p.status || 'PLANEJAMENTO',
    dataInicio: p.data_inicio || '', dataPrevistaFim: p.data_prevista_fim || '', dataConclusao: p.data_conclusao || '',
    criadoPor: p.criado_por || '', criadoEm: p.criado_em, empresaId: p.empresa_id || '',
    diasTrabalho: normalizarDiasTrabalho(p.dias_trabalho),
    publico: !!p.publico,
    tarefasTotal: extra.tarefasTotal || 0, tarefasConcluidas: extra.tarefasConcluidas || 0,
  };
}

function tarefaParaApi(t: any, predecessoras: any[] = [], recursos: any[] = [], atendimentoIds: string[] = []) {
  return {
    id: t.id, projetoId: t.projeto_id, tarefaPaiId: t.tarefa_pai_id || '',
    titulo: t.titulo, descricao: t.descricao || '', responsavel: t.responsavel || '',
    status: t.status || 'Não Iniciado', dataInicio: t.data_inicio || '', dataFim: t.data_fim || '',
    ordem: t.ordem || 0, criadoEm: t.criado_em, concluidoEm: t.concluido_em || '',
    duracaoDias: t.duracao_dias || 1, percentualConcluido: t.percentual_concluido || 0,
    modo: t.modo === 'MANUAL' ? 'MANUAL' : 'AUTOMÁTICO',
    prioridade: t.prioridade ?? 500, duracaoEstimada: !!t.duracao_estimada, inativa: !!t.inativa,
    segmento: t.segmento || '', modulo: t.modulo || '', submodulo: t.submodulo || '',
    // predecessoras: forma rica (tela "Informações sobre a tarefa", com Tipo
    // FS/SS/FF/SF e Latência); predecessorasIds: só os ids, pra manter a
    // edição rápida (digitar números na tabela) funcionando sem mudança
    predecessoras: (predecessoras || []).map((p: any) => ({ predecessoraId: p.predecessora_id, tipo: p.tipo || 'FS', latenciaDias: p.latencia_dias || 0 })),
    predecessorasIds: (predecessoras || []).map((p: any) => p.predecessora_id),
    recursos: (recursos || []).map((r: any) => ({ nome: r.nome, unidades: r.unidades ?? 100, custo: r.custo || 0 })),
    atendimentoIds: atendimentoIds || [],
  };
}

// soma/subtrai UM dia calendário de uma data yyyy-MM-dd, sem depender de
// timezone local — primitivo usado só internamente pelas funções de dias
// úteis abaixo
function somaUmDiaIso(iso: string, passo: 1 | -1): string {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + passo);
  return d.toISOString().slice(0, 10);
}
// dias da semana em que se trabalha pra um projeto (0=domingo...6=sábado,
// igual Date.getUTCDay()) — configurável por projeto (campo dias_trabalho),
// padrão seg-sex, igual ao calendário padrão do MS Project
const DIAS_TRABALHO_PADRAO = [1, 2, 3, 4, 5];
function normalizarDiasTrabalho(valor: any): number[] {
  if (!Array.isArray(valor)) return DIAS_TRABALHO_PADRAO;
  const dias = [...new Set(valor.map((v: any) => parseInt(v, 10)).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((a, b) => a - b);
  return dias.length > 0 ? dias : DIAS_TRABALHO_PADRAO;
}
async function diasTrabalhoDoProjeto(projetoId: string): Promise<Set<number>> {
  const { data } = await db.from('projetos').select('dias_trabalho').eq('id', projetoId).maybeSingle();
  return new Set(normalizarDiasTrabalho(data && data.dias_trabalho));
}
function ehDiaNaoUtil(iso: string, diasTrabalho: Set<number>): boolean {
  const dia = new Date(iso + 'T00:00:00Z').getUTCDay(); // 0=domingo, 6=sábado
  return !diasTrabalho.has(dia);
}

// soma/subtrai dias ÚTEIS (pula os dias fora de diasTrabalho) de uma data —
// toda a contagem de prazo de tarefa (Duração, datas calculadas a partir de
// predecessora) ignora esses dias
function addDiasIso(iso: string, dias: number, diasTrabalho: Set<number>): string {
  let atual = iso;
  const passo: 1 | -1 = dias >= 0 ? 1 : -1;
  let restante = Math.abs(dias);
  while (restante > 0) {
    atual = somaUmDiaIso(atual, passo);
    if (!ehDiaNaoUtil(atual, diasTrabalho)) restante--;
  }
  return atual;
}
// conta os dias ÚTEIS entre duas datas, incluindo os dois extremos (ex:
// segunda até a mesma segunda = 1 dia útil; segunda até terça = 2) — é
// diretamente a Duração em dias, sem precisar somar 1 depois
function duracaoUteisEntre(deIso: string, ateIso: string, diasTrabalho: Set<number>): number {
  if (ateIso < deIso) return duracaoUteisEntre(ateIso, deIso, diasTrabalho);
  let atual = deIso;
  let contador = 0;
  while (atual <= ateIso) {
    if (!ehDiaNaoUtil(atual, diasTrabalho)) contador++;
    atual = somaUmDiaIso(atual, 1);
  }
  return contador;
}

// sincronia de 3 vias Duração/Início/Término (mesmo comportamento do MS
// Project): editar Início move a tarefa inteira (duração fixa); editar
// Término muda a duração (início fixo); editar Duração move o Término
// (início fixo); editar Início+Término junto recalcula a duração
function calcularSincroniaTarefa(existente: any, req: any, diasTrabalho: Set<number>) {
  const temInicio = req.dataInicio !== undefined;
  const temFim = req.dataFim !== undefined;
  const temDuracao = req.duracaoDias !== undefined;

  const inicioAtual = existente.data_inicio || null;
  const fimAtual = existente.data_fim || null;
  const duracaoAtual = existente.duracao_dias || 1;

  const inicioNovo = temInicio ? (req.dataInicio || null) : inicioAtual;
  const fimNovo = temFim ? (req.dataFim || null) : fimAtual;
  const duracaoParsed = temDuracao ? Math.max(1, parseInt(req.duracaoDias, 10) || 1) : duracaoAtual;

  if (temInicio && temFim) {
    if (inicioNovo && fimNovo) {
      return { data_inicio: inicioNovo, data_fim: fimNovo, duracao_dias: Math.max(1, duracaoUteisEntre(inicioNovo, fimNovo, diasTrabalho)) };
    }
    return { data_inicio: inicioNovo, data_fim: fimNovo, duracao_dias: duracaoAtual };
  }
  if (temInicio && temDuracao) {
    return { data_inicio: inicioNovo, data_fim: inicioNovo ? addDiasIso(inicioNovo, duracaoParsed - 1, diasTrabalho) : fimAtual, duracao_dias: duracaoParsed };
  }
  if (temFim && temDuracao) {
    return { data_inicio: fimNovo ? addDiasIso(fimNovo, -(duracaoParsed - 1), diasTrabalho) : inicioAtual, data_fim: fimNovo, duracao_dias: duracaoParsed };
  }
  if (temInicio) {
    if (!inicioNovo) return { data_inicio: null, data_fim: null, duracao_dias: duracaoAtual };
    return { data_inicio: inicioNovo, data_fim: addDiasIso(inicioNovo, duracaoAtual - 1, diasTrabalho), duracao_dias: duracaoAtual };
  }
  if (temFim) {
    const duracao = (inicioAtual && fimNovo) ? Math.max(1, duracaoUteisEntre(inicioAtual, fimNovo, diasTrabalho)) : duracaoAtual;
    return { data_inicio: inicioAtual, data_fim: fimNovo, duracao_dias: duracao };
  }
  if (temDuracao) {
    return { data_inicio: inicioAtual, data_fim: inicioAtual ? addDiasIso(inicioAtual, duracaoParsed - 1, diasTrabalho) : fimAtual, duracao_dias: duracaoParsed };
  }
  return { data_inicio: inicioAtual, data_fim: fimAtual, duracao_dias: duracaoAtual };
}

// reagenda as tarefas em modo AUTOMÁTICO com predecessora, respeitando o
// Tipo de cada dependência (igual MS Project):
//   FS (Fim-Início, padrão): início ≥ fim da predecessora + 1 + latência
//   SS (Início-Início):      início ≥ início da predecessora + latência
//   FF (Fim-Fim):            fim    ≥ fim da predecessora + latência
//   SF (Início-Fim):         fim    ≥ início da predecessora + latência
// (latência em dias — negativa = antecipação/sobreposição). Quando há mais
// de uma predecessora, vale a que exige o início mais tardio. Iterativo,
// pra propagar em cadeia (A -> B -> C).
function recalcularDatasAutomaticas(tarefas: any[], predsMap: Record<string, any[]>, diasTrabalho: Set<number>) {
  const porId = new Map(tarefas.map((t: any) => [String(t.id), t]));
  for (let iteracao = 0; iteracao < tarefas.length + 1; iteracao++) {
    let mudou = false;
    for (const t of tarefas) {
      if (t.modo !== 'AUTOMÁTICO') continue;
      const preds = predsMap[t.id] || [];
      if (preds.length === 0) continue;
      const duracao = t.duracao_dias || 1;
      let inicioMinimo: string | null = null;
      for (const rel of preds) {
        const p = porId.get(String(rel.predecessora_id));
        if (!p) continue;
        const lat = rel.latencia_dias || 0;
        let candidato: string | null = null;
        if (rel.tipo === 'SS') {
          candidato = p.data_inicio ? addDiasIso(p.data_inicio, lat, diasTrabalho) : null;
        } else if (rel.tipo === 'FF') {
          const fimAlvo = p.data_fim ? addDiasIso(p.data_fim, lat, diasTrabalho) : null;
          candidato = fimAlvo ? addDiasIso(fimAlvo, -(duracao - 1), diasTrabalho) : null;
        } else if (rel.tipo === 'SF') {
          const fimAlvo = p.data_inicio ? addDiasIso(p.data_inicio, lat, diasTrabalho) : null;
          candidato = fimAlvo ? addDiasIso(fimAlvo, -(duracao - 1), diasTrabalho) : null;
        } else {
          candidato = p.data_fim ? addDiasIso(p.data_fim, 1 + lat, diasTrabalho) : null;
        }
        if (candidato && (!inicioMinimo || candidato > inicioMinimo)) inicioMinimo = candidato;
      }
      if (!inicioMinimo || inicioMinimo === t.data_inicio) continue;
      t.data_inicio = inicioMinimo;
      t.data_fim = addDiasIso(inicioMinimo, duracao - 1, diasTrabalho);
      mudou = true;
    }
    if (!mudou) break;
  }
  return tarefas;
}

// % concluída de uma tarefa-mãe passa a ser calculada a partir das filhas
// (média ponderada pela Duração de cada uma — uma subtarefa maior pesa mais
// no total), igual ao rollup automático do MS Project. Só mexe em quem TEM
// filha; tarefa-folha continua com o valor digitado manualmente. Processa
// da mais profunda pra mais rasa, pra uma avó já herdar o rollup da mãe.
function recalcularPercentuaisPais(tarefas: any[]) {
  const porId = new Map(tarefas.map((t: any) => [String(t.id), t]));
  const filhosPorPai = new Map<string, any[]>();
  for (const t of tarefas) {
    if (!t.tarefa_pai_id) continue;
    const lista = filhosPorPai.get(String(t.tarefa_pai_id)) || [];
    lista.push(t);
    filhosPorPai.set(String(t.tarefa_pai_id), lista);
  }
  function profundidade(t: any): number {
    let n = 0;
    let atual = t;
    while (atual && atual.tarefa_pai_id) {
      atual = porId.get(String(atual.tarefa_pai_id));
      n++;
      if (n > 50) break;
    }
    return n;
  }
  const ordenadas = [...tarefas].sort((a: any, b: any) => profundidade(b) - profundidade(a));
  for (const t of ordenadas) {
    const filhos = filhosPorPai.get(String(t.id));
    if (!filhos || filhos.length === 0) continue;
    let somaPeso = 0;
    let somaPonderada = 0;
    for (const f of filhos) {
      const peso = f.duracao_dias || 1;
      somaPeso += peso;
      somaPonderada += peso * (f.percentual_concluido || 0);
    }
    t.percentual_concluido = somaPeso > 0 ? Math.round(somaPonderada / somaPeso) : 0;
  }
  return tarefas;
}

// Início/Término de uma tarefa-mãe passam a ser calculados a partir das
// filhas (primeira data de início e última data de término entre elas),
// igual ao rollup automático do MS Project — mesmo espírito do rollup de
// percentual acima. Só mexe em quem TEM filha; tarefa-folha continua
// controlando suas próprias datas (manual ou via predecessora). Processa
// da mais profunda pra mais rasa, pra uma avó já herdar o rollup da mãe.
function recalcularDatasPais(tarefas: any[], diasTrabalho: Set<number>) {
  const porId = new Map(tarefas.map((t: any) => [String(t.id), t]));
  const filhosPorPai = new Map<string, any[]>();
  for (const t of tarefas) {
    if (!t.tarefa_pai_id) continue;
    const lista = filhosPorPai.get(String(t.tarefa_pai_id)) || [];
    lista.push(t);
    filhosPorPai.set(String(t.tarefa_pai_id), lista);
  }
  function profundidade(t: any): number {
    let n = 0;
    let atual = t;
    while (atual && atual.tarefa_pai_id) {
      atual = porId.get(String(atual.tarefa_pai_id));
      n++;
      if (n > 50) break;
    }
    return n;
  }
  const ordenadas = [...tarefas].sort((a: any, b: any) => profundidade(b) - profundidade(a));
  for (const t of ordenadas) {
    const filhos = filhosPorPai.get(String(t.id));
    if (!filhos || filhos.length === 0) continue;
    let inicioMinimo: string | null = null;
    let fimMaximo: string | null = null;
    for (const f of filhos) {
      if (f.data_inicio && (!inicioMinimo || f.data_inicio < inicioMinimo)) inicioMinimo = f.data_inicio;
      if (f.data_fim && (!fimMaximo || f.data_fim > fimMaximo)) fimMaximo = f.data_fim;
    }
    t.data_inicio = inicioMinimo;
    t.data_fim = fimMaximo;
    t.duracao_dias = (inicioMinimo && fimMaximo) ? Math.max(1, duracaoUteisEntre(inicioMinimo, fimMaximo, diasTrabalho)) : (t.duracao_dias || 1);
  }
  return tarefas;
}

async function predecessorasPorTarefa(tarefaIds: string[]) {
  if (tarefaIds.length === 0) return {} as Record<string, any[]>;
  const { data } = await db.from('projeto_tarefa_predecessoras').select('tarefa_id,predecessora_id,tipo,latencia_dias').in('tarefa_id', tarefaIds);
  const mapa: Record<string, any[]> = {};
  (data || []).forEach((p: any) => { (mapa[p.tarefa_id] = mapa[p.tarefa_id] || []).push(p); });
  return mapa;
}

async function recursosPorTarefa(tarefaIds: string[]) {
  if (tarefaIds.length === 0) return {} as Record<string, any[]>;
  const { data } = await db.from('projeto_tarefa_recursos').select('tarefa_id,nome,unidades,custo').in('tarefa_id', tarefaIds).order('ordem', { ascending: true });
  const mapa: Record<string, any[]> = {};
  (data || []).forEach((r: any) => { (mapa[r.tarefa_id] = mapa[r.tarefa_id] || []).push(r); });
  return mapa;
}

async function atendimentosPorTarefa(tarefaIds: string[]) {
  if (tarefaIds.length === 0) return {} as Record<string, string[]>;
  const { data } = await db.from('projeto_tarefa_atendimentos').select('tarefa_id,atendimento_id').in('tarefa_id', tarefaIds);
  const mapa: Record<string, string[]> = {};
  (data || []).forEach((v: any) => { (mapa[v.tarefa_id] = mapa[v.tarefa_id] || []).push(v.atendimento_id); });
  return mapa;
}

const TIPOS_PREDECESSORA_VALIDOS = new Set(['FS', 'SS', 'FF', 'SF']);

// aceita tanto a forma rica (req.predecessoras, vinda da tela "Informações
// sobre a tarefa", com Tipo/Latência) quanto a forma simples (req.
// predecessorasIds, vinda da edição rápida por número na tabela — sempre
// FS/latência 0); devolve null quando nenhuma das duas veio na request
// (então acaoCriarTarefa/acaoAtualizarTarefa não mexem nas predecessoras)
function normalizarPredecessoras(tarefaId: string, req: any): { predecessora_id: string; tipo: string; latencia_dias: number }[] | null {
  if (Array.isArray(req.predecessoras)) {
    return req.predecessoras
      .map((p: any) => ({
        predecessora_id: String(p.predecessoraId || ''),
        tipo: TIPOS_PREDECESSORA_VALIDOS.has(p.tipo) ? p.tipo : 'FS',
        latencia_dias: parseInt(p.latenciaDias, 10) || 0,
      }))
      .filter((p: any) => p.predecessora_id && p.predecessora_id !== String(tarefaId));
  }
  if (Array.isArray(req.predecessorasIds)) {
    const ids: string[] = Array.from(new Set<string>(req.predecessorasIds.map((id: any) => String(id))));
    return ids
      .filter((id) => id && id !== String(tarefaId))
      .map((id) => ({ predecessora_id: id, tipo: 'FS', latencia_dias: 0 }));
  }
  return null;
}

async function salvarPredecessoras(tarefaId: string, lista: { predecessora_id: string; tipo: string; latencia_dias: number }[]) {
  await db.from('projeto_tarefa_predecessoras').delete().eq('tarefa_id', tarefaId);
  if (lista.length === 0) return;
  const registros = lista.map((p) => ({ id: gerarId(), tarefa_id: tarefaId, predecessora_id: p.predecessora_id, tipo: p.tipo, latencia_dias: p.latencia_dias }));
  await db.from('projeto_tarefa_predecessoras').insert(registros);
}

// substitui a lista de recursos da tarefa (aba Recursos da tela de
// informações) e mantém "responsavel" em sincronia (nomes separados por
// vírgula) — é o que a coluna "Nomes dos recursos" da tabela edita direto,
// sem precisar abrir a tela
async function salvarRecursos(tarefaId: string, lista: any[]) {
  await db.from('projeto_tarefa_recursos').delete().eq('tarefa_id', tarefaId);
  const validos = (lista || [])
    .map((r: any) => ({ nome: String(r.nome || '').trim(), unidades: Number(r.unidades) || 100, custo: Number(r.custo) || 0 }))
    .filter((r: any) => r.nome);
  if (validos.length > 0) {
    const registros = validos.map((r: any, i: number) => ({ id: gerarId(), tarefa_id: tarefaId, nome: r.nome, unidades: r.unidades, custo: r.custo, ordem: i }));
    await db.from('projeto_tarefa_recursos').insert(registros);
  }
  await db.from('projeto_tarefas').update({ responsavel: validos.map((r: any) => r.nome).join(', ') }).eq('id', tarefaId);
}

// recalcula o cronograma automático do projeto inteiro (chamado após criar/
// editar/remover qualquer tarefa, já que mudar uma tarefa pode afetar as
// datas de outras que dependem dela) e devolve todas as tarefas já
// atualizadas, prontas pra API devolver de uma vez só
async function recalcularEPersistirProjeto(projetoId: string) {
  const { data: tarefasDb } = await db.from('projeto_tarefas').select('*').eq('projeto_id', projetoId).order('criado_em', { ascending: true });
  const tarefas = tarefasDb || [];
  const ids = tarefas.map((t: any) => t.id);
  const [predsMap, recursosMap, atendimentosMap, diasTrabalho] = await Promise.all([predecessorasPorTarefa(ids), recursosPorTarefa(ids), atendimentosPorTarefa(ids), diasTrabalhoDoProjeto(projetoId)]);

  const antes = new Map<string, { data_inicio: string | null; data_fim: string | null; duracao_dias: number; percentual_concluido: number }>(
    tarefas.map((t: any) => [t.id, { data_inicio: t.data_inicio, data_fim: t.data_fim, duracao_dias: t.duracao_dias, percentual_concluido: t.percentual_concluido }]),
  );
  recalcularDatasAutomaticas(tarefas, predsMap, diasTrabalho);
  recalcularDatasPais(tarefas, diasTrabalho);
  recalcularPercentuaisPais(tarefas);

  for (const t of tarefas) {
    const original = antes.get(t.id);
    if (!original) continue;
    const atualizacao: Record<string, unknown> = {};
    if (original.data_inicio !== t.data_inicio) atualizacao.data_inicio = t.data_inicio;
    if (original.data_fim !== t.data_fim) atualizacao.data_fim = t.data_fim;
    if (original.duracao_dias !== t.duracao_dias) atualizacao.duracao_dias = t.duracao_dias;
    if (original.percentual_concluido !== t.percentual_concluido) atualizacao.percentual_concluido = t.percentual_concluido;
    if (Object.keys(atualizacao).length > 0) {
      await db.from('projeto_tarefas').update(atualizacao).eq('id', t.id);
    }
  }

  return tarefas.map((t: any) => tarefaParaApi(t, predsMap[t.id] || [], recursosMap[t.id] || [], atendimentosMap[t.id] || []));
}

// ids dos projetos (dentre os informados) em que essa conta USUARIO tem
// pelo menos uma tarefa atribuída — via um recurso do cadastro (Recursos >
// "É um usuário") vinculado a ela, cujo NOME apareça nos recursos de
// alguma tarefa daquele projeto (o vínculo tarefa<->recurso é por nome,
// não por id, ver projeto_tarefa_recursos)
async function projetosComTarefaAtribuida(projetoIds: string[], contaId: string): Promise<Set<string>> {
  if (projetoIds.length === 0) return new Set();
  const { data: recursos } = await db.from('projeto_recursos_cadastro').select('projeto_id,nome').eq('usuario_id', contaId).in('projeto_id', projetoIds);
  if (!recursos || recursos.length === 0) return new Set();
  const nomesPorProjeto = new Map<string, Set<string>>();
  recursos.forEach((r: any) => {
    const set = nomesPorProjeto.get(r.projeto_id) || new Set<string>();
    set.add(r.nome);
    nomesPorProjeto.set(r.projeto_id, set);
  });
  const { data: tarefas } = await db.from('projeto_tarefas').select('id,projeto_id').in('projeto_id', [...nomesPorProjeto.keys()]);
  const projetoPorTarefa = new Map<string, string>();
  (tarefas || []).forEach((t: any) => projetoPorTarefa.set(t.id, t.projeto_id));
  const idsTarefa = [...projetoPorTarefa.keys()];
  if (idsTarefa.length === 0) return new Set();
  const { data: tarefaRecursos } = await db.from('projeto_tarefa_recursos').select('tarefa_id,nome').in('tarefa_id', idsTarefa);
  const resultado = new Set<string>();
  (tarefaRecursos || []).forEach((tr: any) => {
    const projetoId = projetoPorTarefa.get(tr.tarefa_id);
    if (projetoId && nomesPorProjeto.get(projetoId)!.has(tr.nome)) resultado.add(projetoId);
  });
  return resultado;
}

async function acaoListarProjetos(req: any) {
  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };

  let query = db.from('projetos').select('*').order('criado_em', { ascending: false });
  if (req.empresaId) query = query.eq('empresa_id', req.empresaId);

  let projetos: any[];
  if (conta.perfil === 'USUARIO') {
    if (!conta.cliente_id) return { ok: true, projetos: [] };
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo) return { ok: true, projetos: [] };
    query = query.eq('cliente', clienteInfo.nome);
    const { data, error } = await query;
    if (error) return { ok: false, erro: error.message };
    const candidatos = data || [];
    if (conta.admin_cliente) {
      // administrador do cliente vê todos os projetos do cliente, público
      // ou não (sempre completo)
      projetos = candidatos;
    } else {
      // usuário comum: projetos públicos do cliente + os não públicos em
      // que ele tem alguma tarefa atribuída (o conteúdo em si é filtrado
      // depois, em acaoObterProjeto — aqui só decide se o projeto aparece
      // na lista)
      const publicos = candidatos.filter((p: any) => p.publico);
      const privados = candidatos.filter((p: any) => !p.publico);
      const idsComTarefa = await projetosComTarefaAtribuida(privados.map((p: any) => p.id), conta.id);
      projetos = [...publicos, ...privados.filter((p: any) => idsComTarefa.has(p.id))];
    }
  } else {
    const { data, error } = await query;
    if (error) return { ok: false, erro: error.message };
    projetos = data || [];
  }

  // progresso (tarefasTotal/tarefasConcluidas) de todos os projetos numa
  // query só, em vez de uma por projeto
  const { data: tarefas } = await db.from('projeto_tarefas').select('projeto_id,status').in('projeto_id', projetos.map((p: any) => p.id));
  const progresso: Record<string, { total: number; concluidas: number }> = {};
  (tarefas || []).forEach((t: any) => {
    const p = (progresso[t.projeto_id] = progresso[t.projeto_id] || { total: 0, concluidas: 0 });
    p.total++;
    if (t.status === 'Concluída') p.concluidas++;
  });

  return {
    ok: true,
    projetos: projetos.map((p: any) => projetoParaApi(p, { tarefasTotal: progresso[p.id]?.total || 0, tarefasConcluidas: progresso[p.id]?.concluidas || 0 })),
  };
}

async function acaoObterProjeto(req: any) {
  if (!req.id) return { ok: false, erro: 'Projeto não informado.' };
  const { data: projeto } = await db.from('projetos').select('*').eq('id', req.id).maybeSingle();
  if (!projeto) return { ok: false, erro: 'Projeto não encontrado.' };

  const { data: conta } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };

  // controle de acesso: ADMIN/ATENDENTE e administrador do cliente veem o
  // projeto completo; usuário comum do cliente só vê as PRÓPRIAS tarefas
  // quando o projeto não é público (filtrado mais abaixo)
  let restringirParaContaId: string | null = null;
  if (conta.perfil === 'USUARIO') {
    if (!conta.cliente_id) return { ok: false, erro: 'Você não tem permissão pra ver esse projeto.' };
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo || clienteInfo.nome !== projeto.cliente) return { ok: false, erro: 'Você não tem permissão pra ver esse projeto.' };
    if (!conta.admin_cliente && !projeto.publico) restringirParaContaId = conta.id;
  }

  const [{ data: tarefasRaw }, { data: vinculos }, { data: recursosCadastro }] = await Promise.all([
    db.from('projeto_tarefas').select('*').eq('projeto_id', req.id).order('criado_em', { ascending: true }),
    db.from('projeto_atendimentos').select('atendimento_id').eq('projeto_id', req.id),
    db.from('projeto_recursos_cadastro').select('*').eq('projeto_id', req.id).order('nome', { ascending: true }),
  ]);
  let lista = tarefasRaw || [];
  const idsTarefas = lista.map((t: any) => t.id);
  const [predsMap, recursosMap, atendimentosMap] = await Promise.all([predecessorasPorTarefa(idsTarefas), recursosPorTarefa(idsTarefas), atendimentosPorTarefa(idsTarefas)]);

  if (restringirParaContaId) {
    const nomesDoUsuario = new Set((recursosCadastro || []).filter((r: any) => r.usuario_id === restringirParaContaId).map((r: any) => r.nome));
    lista = lista.filter((t: any) => (recursosMap[t.id] || []).some((r: any) => nomesDoUsuario.has(r.nome)));
  }

  const total = lista.length;
  const concluidas = lista.filter((t: any) => t.status === 'Concluída').length;
  return {
    ok: true,
    projeto: projetoParaApi(projeto, { tarefasTotal: total, tarefasConcluidas: concluidas }),
    tarefas: lista.map((t: any) => tarefaParaApi(t, predsMap[t.id] || [], recursosMap[t.id] || [], atendimentosMap[t.id] || [])),
    atendimentoIds: (vinculos || []).map((v: any) => v.atendimento_id),
    recursosCadastro: (recursosCadastro || []).map((r: any) => ({ id: r.id, projetoId: r.projeto_id, nome: r.nome, custo: r.custo || 0, atendenteId: r.atendente_id || '', ehUsuario: !!r.usuario_id, usuarioId: r.usuario_id || '' })),
  };
}

async function acaoCriarProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra criar projetos.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Preencha o nome do projeto.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro = {
    id: gerarId(), nome: req.nome, descricao: req.descricao || '', cliente: req.cliente || '',
    responsavel: req.responsavel || '', status: req.status || 'PLANEJAMENTO',
    data_inicio: req.dataInicio || null, data_prevista_fim: req.dataPrevistaFim || null,
    dias_trabalho: normalizarDiasTrabalho(req.diasTrabalho),
    publico: !!req.publico,
    criado_por: conta ? conta.nome : '', empresa_id: req.empresaId || null,
  };
  const { error } = await db.from('projetos').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, id: registro.id };
}

async function acaoAtualizarProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra editar projetos.' };
  if (!req.id) return { ok: false, erro: 'Projeto não informado.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Preencha o nome do projeto.' };
  const { data: existente } = await db.from('projetos').select('status,data_conclusao').eq('id', req.id).maybeSingle();
  if (!existente) return { ok: false, erro: 'Projeto não encontrado.' };

  const statusFinal = req.status || 'PLANEJAMENTO';
  // Data de Conclusão some auto-preenchida com hoje quando o projeto vira
  // CONCLUÍDO sem ela ter sido informada — mesmo padrão do Data Prevista
  // do atendimento
  let dataConclusao = req.dataConclusao || existente.data_conclusao;
  if (statusFinal === 'CONCLUÍDO' && !dataConclusao) dataConclusao = dataAtualIso();
  if (statusFinal !== 'CONCLUÍDO') dataConclusao = req.dataConclusao || null;

  const atualizado = {
    nome: req.nome, descricao: req.descricao || '', cliente: req.cliente || '',
    responsavel: req.responsavel || '', status: statusFinal,
    data_inicio: req.dataInicio || null, data_prevista_fim: req.dataPrevistaFim || null,
    data_conclusao: dataConclusao,
    dias_trabalho: normalizarDiasTrabalho(req.diasTrabalho),
    publico: !!req.publico,
  };
  const { error } = await db.from('projetos').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  // os dias em que se trabalha podem ter mudado — recalcula Duração/Início/
  // Término de todas as tarefas do projeto contra o calendário novo
  await recalcularEPersistirProjeto(req.id);
  return { ok: true };
}

async function acaoRemoverProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover projetos.' };
  await db.from('projetos').delete().eq('id', req.id);
  return { ok: true };
}

async function acaoVincularAtendimentoProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  if (!req.projetoId || !req.atendimentoId) return { ok: false, erro: 'Projeto e atendimento são obrigatórios.' };
  const { error } = await db.from('projeto_atendimentos').insert({ id: gerarId(), projeto_id: req.projetoId, atendimento_id: req.atendimentoId });
  if (error && !String(error.message).includes('duplicate')) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoDesvincularAtendimentoProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  await db.from('projeto_atendimentos').delete().eq('projeto_id', req.projetoId).eq('atendimento_id', req.atendimentoId);
  return { ok: true };
}

const STATUS_TAREFA_VALIDOS = new Set(['Não Iniciado', 'Agendado', 'Em Andamento', 'Parado', 'Concluída']);

async function acaoCriarTarefa(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra criar tarefas.' };
  if (!req.projetoId) return { ok: false, erro: 'Projeto não informado.' };
  if (!req.titulo || !String(req.titulo).trim()) return { ok: false, erro: 'Preencha o título da tarefa.' };
  const status = STATUS_TAREFA_VALIDOS.has(req.status) ? req.status : 'Não Iniciado';
  const modo = req.modo === 'MANUAL' ? 'MANUAL' : 'AUTOMÁTICO';
  const duracaoDias = Math.max(1, parseInt(req.duracaoDias, 10) || 1);
  const percentual = Math.min(100, Math.max(0, parseInt(req.percentualConcluido, 10) || 0));
  const prioridade = Math.min(1000, Math.max(0, parseInt(req.prioridade, 10) || 500));
  const registro = {
    id: gerarId(), projeto_id: req.projetoId, tarefa_pai_id: req.tarefaPaiId || null,
    titulo: req.titulo, descricao: req.descricao || '', responsavel: req.responsavel || '',
    status, data_inicio: req.dataInicio || null, data_fim: req.dataFim || null,
    duracao_dias: duracaoDias, percentual_concluido: percentual, modo,
    prioridade, duracao_estimada: !!req.duracaoEstimada, inativa: !!req.inativa,
    segmento: req.segmento || '', modulo: req.modulo || '', submodulo: req.submodulo || '',
    concluido_em: status === 'Concluída' ? new Date().toISOString() : null,
  };
  const { error } = await db.from('projeto_tarefas').insert(registro);
  if (error) return { ok: false, erro: error.message };

  const preds = normalizarPredecessoras(registro.id, req);
  if (preds) await salvarPredecessoras(registro.id, preds);
  if (Array.isArray(req.recursos)) await salvarRecursos(registro.id, req.recursos);

  const tarefas = await recalcularEPersistirProjeto(req.projetoId);
  return { ok: true, id: registro.id, tarefas };
}

// gera a linha automática da aba "Atualizações" — compara o valor antigo
// (existente, já em snake_case) com o novo (atualizacao, o que de fato foi
// gravado — já passou pelas validações/normalizações acima, então reflete
// o valor real) campo a campo, só pros campos "importantes" (não polui o
// histórico com toda tecla de Anotações); uma chamada de atualizarTarefa
// vira UMA linha, com uma frase por campo que mudou de verdade
const ROTULOS_CAMPO_ATUALIZACAO: Record<string, string> = {
  titulo: 'Nome', status: 'Status', percentual_concluido: '% concluída',
  data_inicio: 'Início', data_fim: 'Término', duracao_dias: 'Duração',
  responsavel: 'Recursos', prioridade: 'Prioridade', segmento: 'Segmento',
  modulo: 'Módulo', submodulo: 'Rotina', inativa: 'Inativa',
};
function formatarValorAtualizacao(campo: string, valor: unknown): string {
  if (valor === null || valor === undefined || String(valor) === '') return '(vazio)';
  if (campo === 'data_inicio' || campo === 'data_fim') return String(valor).split('-').reverse().join('/');
  if (campo === 'percentual_concluido') return `${valor}%`;
  if (campo === 'duracao_dias') return `${valor} d`;
  if (campo === 'inativa') return valor ? 'Sim' : 'Não';
  return String(valor);
}
async function registrarAtualizacaoAutomatica(tarefaId: string, contaId: string, existente: any, atualizacao: Record<string, unknown>) {
  const linhas: string[] = [];
  for (const campo of Object.keys(ROTULOS_CAMPO_ATUALIZACAO)) {
    if (!(campo in atualizacao)) continue;
    const antes = existente[campo];
    const depois = (atualizacao as any)[campo];
    if (String(antes ?? '') === String(depois ?? '')) continue;
    linhas.push(`<b>${ROTULOS_CAMPO_ATUALIZACAO[campo]}</b> alterado de "${formatarValorAtualizacao(campo, antes)}" para "${formatarValorAtualizacao(campo, depois)}"`);
  }
  if (linhas.length === 0) return;
  const { data: conta } = await db.from('contas').select('nome').eq('id', contaId).maybeSingle();
  await db.from('projeto_tarefa_atualizacoes').insert({
    id: gerarId(), tarefa_id: tarefaId, tipo: 'automatica',
    autor_nome: conta?.nome || 'Sistema', texto: linhas.join('<br>'),
  });
}

async function acaoListarAtualizacoesTarefa(req: any) {
  if (!req.tarefaId) return { ok: false, erro: 'Tarefa não informada.' };
  const { data, error } = await db.from('projeto_tarefa_atualizacoes').select('*').eq('tarefa_id', req.tarefaId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return {
    ok: true,
    atualizacoes: (data || []).map((a: any) => ({ id: a.id, tipo: a.tipo, autorNome: a.autor_nome, texto: a.texto, criadoEm: a.criado_em })),
  };
}

async function acaoCriarAtualizacaoTarefa(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra adicionar atualização.' };
  if (!req.tarefaId) return { ok: false, erro: 'Tarefa não informada.' };
  const texto = String(req.texto || '').trim();
  if (!texto) return { ok: false, erro: 'Escreva algo antes de adicionar.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro = { id: gerarId(), tarefa_id: req.tarefaId, tipo: 'manual', autor_nome: conta?.nome || 'Alguém', texto };
  const { error } = await db.from('projeto_tarefa_atualizacoes').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, atualizacao: { id: registro.id, tipo: 'manual', autorNome: registro.autor_nome, texto, criadoEm: new Date().toISOString() } };
}

// atualização parcial de propósito — o Kanban (arrastar card), o Gantt e a
// tabela de tarefas (cada célula editada isoladamente) mandam só o campo
// que mudou, sem precisar reenviar a tarefa inteira; o formulário de edição
// manda tudo. Sempre devolve a lista inteira de tarefas do projeto porque
// editar uma tarefa (data, duração ou predecessora) pode recalcular as
// datas de outras que dependem dela.
async function acaoAtualizarTarefa(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra editar tarefas.' };
  if (!req.id) return { ok: false, erro: 'Tarefa não informada.' };
  const { data: existente } = await db.from('projeto_tarefas').select('*').eq('id', req.id).maybeSingle();
  if (!existente) return { ok: false, erro: 'Tarefa não encontrada.' };

  const atualizacao: Record<string, unknown> = {};
  if (req.titulo !== undefined) {
    if (!String(req.titulo).trim()) return { ok: false, erro: 'Preencha o título da tarefa.' };
    atualizacao.titulo = req.titulo;
  }
  if (req.descricao !== undefined) atualizacao.descricao = req.descricao || '';
  if (req.responsavel !== undefined) atualizacao.responsavel = req.responsavel || '';
  if (req.status !== undefined) {
    if (!STATUS_TAREFA_VALIDOS.has(req.status)) return { ok: false, erro: 'Status inválido.' };
    atualizacao.status = req.status;
    if (req.status === 'Concluída' && existente.status !== 'Concluída') atualizacao.concluido_em = new Date().toISOString();
    else if (req.status !== 'Concluída') atualizacao.concluido_em = null;
  }
  if (req.modo !== undefined) atualizacao.modo = req.modo === 'MANUAL' ? 'MANUAL' : 'AUTOMÁTICO';
  if (req.percentualConcluido !== undefined) {
    const pct = parseInt(req.percentualConcluido, 10);
    atualizacao.percentual_concluido = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
  }
  if (req.prioridade !== undefined) {
    const p = parseInt(req.prioridade, 10);
    atualizacao.prioridade = Number.isFinite(p) ? Math.min(1000, Math.max(0, p)) : 500;
  }
  if (req.duracaoEstimada !== undefined) atualizacao.duracao_estimada = !!req.duracaoEstimada;
  if (req.inativa !== undefined) atualizacao.inativa = !!req.inativa;
  if (req.segmento !== undefined) atualizacao.segmento = req.segmento || '';
  if (req.modulo !== undefined) atualizacao.modulo = req.modulo || '';
  if (req.submodulo !== undefined) atualizacao.submodulo = req.submodulo || '';
  if (req.dataInicio !== undefined || req.dataFim !== undefined || req.duracaoDias !== undefined) {
    const diasTrabalho = await diasTrabalhoDoProjeto(existente.projeto_id);
    const sync = calcularSincroniaTarefa(existente, req, diasTrabalho);
    atualizacao.data_inicio = sync.data_inicio;
    atualizacao.data_fim = sync.data_fim;
    atualizacao.duracao_dias = sync.duracao_dias;
  }

  if (Object.keys(atualizacao).length > 0) {
    const { error } = await db.from('projeto_tarefas').update(atualizacao).eq('id', req.id);
    if (error) return { ok: false, erro: error.message };
    await registrarAtualizacaoAutomatica(req.id, req.contaId, existente, atualizacao);
  }

  const preds = normalizarPredecessoras(req.id, req);
  if (preds) await salvarPredecessoras(req.id, preds);
  if (Array.isArray(req.recursos)) await salvarRecursos(req.id, req.recursos);

  const tarefas = await recalcularEPersistirProjeto(existente.projeto_id);
  return { ok: true, tarefas };
}

async function acaoRemoverTarefa(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover tarefas.' };
  const { data: existente } = await db.from('projeto_tarefas').select('projeto_id').eq('id', req.id).maybeSingle();
  await db.from('projeto_tarefas').delete().eq('id', req.id);
  const tarefas = existente ? await recalcularEPersistirProjeto(existente.projeto_id) : [];
  return { ok: true, tarefas };
}

// vínculo tarefa -> atendimento — pra abrir o atendimento direto de dentro
// da tarefa que o gerou (aba Recursos da tela de informações, quando o
// atendimento foi criado a partir de um recurso vinculado a um atendente)
async function acaoVincularAtendimentoTarefa(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  if (!req.tarefaId || !req.atendimentoId) return { ok: false, erro: 'Tarefa e atendimento são obrigatórios.' };
  const { error } = await db.from('projeto_tarefa_atendimentos').insert({ id: gerarId(), tarefa_id: req.tarefaId, atendimento_id: req.atendimentoId });
  if (error && !String(error.message).includes('duplicate')) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoDesvincularAtendimentoTarefa(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  await db.from('projeto_tarefa_atendimentos').delete().eq('tarefa_id', req.tarefaId).eq('atendimento_id', req.atendimentoId);
  return { ok: true };
}

/* ---------- anexos do projeto e das tarefas — tabelas próprias, mesmo
   padrão de orcamento_anexos/atividade_anexos ---------- */
async function acaoListarAnexosProjeto(req: any) {
  if (!req.projetoId) return { ok: false, erro: 'Projeto não informado.' };
  const { data, error } = await db.from('projeto_anexos').select('*').eq('projeto_id', req.projetoId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, anexos: (data || []).map((a: any) => ({ id: a.id, projetoId: a.projeto_id, nome: a.nome, url: a.url })) };
}

async function acaoAdicionarAnexoProjeto(req: any) {
  if (!req.projetoId) return { ok: false, erro: 'Projeto não informado.' };
  try {
    const salvo = await salvarAnexo(req.base64, req.tipo, req.nome);
    const registro = { id: gerarId(), projeto_id: req.projetoId, nome: salvo.nome, url: salvo.url };
    const { error } = await db.from('projeto_anexos').insert(registro);
    if (error) return { ok: false, erro: error.message };
    return { ok: true, anexo: { id: registro.id, projetoId: req.projetoId, nome: registro.nome, url: registro.url } };
  } catch (e) {
    return { ok: false, erro: 'Não foi possível enviar o anexo.' };
  }
}

async function acaoRemoverAnexoProjeto(req: any) {
  await db.from('projeto_anexos').delete().eq('id', req.id);
  return { ok: true };
}

async function acaoListarAnexosTarefa(req: any) {
  if (!req.tarefaId) return { ok: false, erro: 'Tarefa não informada.' };
  const { data, error } = await db.from('projeto_tarefa_anexos').select('*').eq('tarefa_id', req.tarefaId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, anexos: (data || []).map((a: any) => ({ id: a.id, tarefaId: a.tarefa_id, nome: a.nome, url: a.url })) };
}

async function acaoAdicionarAnexoTarefa(req: any) {
  if (!req.tarefaId) return { ok: false, erro: 'Tarefa não informada.' };
  try {
    const salvo = await salvarAnexo(req.base64, req.tipo, req.nome);
    const registro = { id: gerarId(), tarefa_id: req.tarefaId, nome: salvo.nome, url: salvo.url };
    const { error } = await db.from('projeto_tarefa_anexos').insert(registro);
    if (error) return { ok: false, erro: error.message };
    return { ok: true, anexo: { id: registro.id, tarefaId: req.tarefaId, nome: registro.nome, url: registro.url } };
  } catch (e) {
    return { ok: false, erro: 'Não foi possível enviar o anexo.' };
  }
}

async function acaoRemoverAnexoTarefa(req: any) {
  await db.from('projeto_tarefa_anexos').delete().eq('id', req.id);
  return { ok: true };
}

// cadastro de recursos do projeto (nome + custo padrão) — alimenta a aba
// Recursos da tela de informações da tarefa, pra selecionar em vez de
// digitar toda vez; não afeta os recursos já atribuídos a tarefas (esses
// vivem em projeto_tarefa_recursos, sem vínculo com este cadastro)
// valida que o id apontado é mesmo uma conta ATENDENTE — evita vincular um
// recurso a uma conta ADMIN/USUARIO por engano
async function validarAtendenteId(atendenteId: string): Promise<string | null> {
  const { data: conta } = await db.from('contas').select('id,perfil').eq('id', atendenteId).maybeSingle();
  if (!conta || conta.perfil !== 'ATENDENTE') return 'Atendente inválido.';
  return null;
}
// mesma ideia, mas validando que é uma conta USUARIO — vínculo usado pra
// restringir as tarefas visíveis quando o projeto não é público (ver
// acaoObterProjeto/acaoListarProjetos)
async function validarUsuarioId(usuarioId: string): Promise<string | null> {
  const { data: conta } = await db.from('contas').select('id,perfil').eq('id', usuarioId).maybeSingle();
  if (!conta || conta.perfil !== 'USUARIO') return 'Usuário inválido.';
  return null;
}

async function acaoCriarRecursoProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  if (!req.projetoId) return { ok: false, erro: 'Projeto não informado.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Preencha o nome do recurso.' };
  if (req.atendenteId) {
    const erroAtendente = await validarAtendenteId(req.atendenteId);
    if (erroAtendente) return { ok: false, erro: erroAtendente };
  }
  if (req.usuarioId) {
    const erroUsuario = await validarUsuarioId(req.usuarioId);
    if (erroUsuario) return { ok: false, erro: erroUsuario };
  }
  const registro = {
    id: gerarId(), projeto_id: req.projetoId, nome: String(req.nome).trim(), custo: Number(req.custo) || 0,
    atendente_id: req.atendenteId || null,
    usuario_id: req.usuarioId || null,
  };
  const { error } = await db.from('projeto_recursos_cadastro').insert(registro);
  if (error) return { ok: false, erro: String(error.message).includes('duplicate') ? 'Já existe um recurso com esse nome nesse projeto.' : error.message };
  return { ok: true, id: registro.id };
}

async function acaoAtualizarRecursoProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  if (!req.id) return { ok: false, erro: 'Recurso não informado.' };
  const atualizacao: Record<string, unknown> = {};
  if (req.nome !== undefined) {
    if (!String(req.nome).trim()) return { ok: false, erro: 'Preencha o nome do recurso.' };
    atualizacao.nome = String(req.nome).trim();
  }
  if (req.custo !== undefined) atualizacao.custo = Number(req.custo) || 0;
  if (req.atendenteId !== undefined) {
    if (req.atendenteId) {
      const erroAtendente = await validarAtendenteId(req.atendenteId);
      if (erroAtendente) return { ok: false, erro: erroAtendente };
      atualizacao.atendente_id = req.atendenteId;
    } else {
      atualizacao.atendente_id = null;
    }
  }
  if (req.usuarioId !== undefined) {
    if (req.usuarioId) {
      const erroUsuario = await validarUsuarioId(req.usuarioId);
      if (erroUsuario) return { ok: false, erro: erroUsuario };
      atualizacao.usuario_id = req.usuarioId;
    } else {
      atualizacao.usuario_id = null;
    }
  }
  const { error } = await db.from('projeto_recursos_cadastro').update(atualizacao).eq('id', req.id);
  if (error) return { ok: false, erro: String(error.message).includes('duplicate') ? 'Já existe um recurso com esse nome nesse projeto.' : error.message };
  return { ok: true };
}

async function acaoRemoverRecursoProjeto(req: any) {
  if (!(await podeGerenciarProjeto(req.contaId))) return { ok: false, erro: 'Sem permissão.' };
  await db.from('projeto_recursos_cadastro').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- orçamentos (proposta comercial: itens por valor/hora, PDF e
   Excel pra envio ao cliente) ---------- */
async function podeGerenciarOrcamento(contaId: string) {
  const { data: conta } = await db.from('contas').select('perfil').eq('id', contaId).maybeSingle();
  return !!(conta && (conta.perfil === 'ADMIN' || conta.perfil === 'ATENDENTE'));
}

function orcamentoItemParaApi(it: any) {
  return {
    id: it.id, itemPaiId: it.item_pai_id || '', descricao: it.descricao,
    qtdHoras: it.qtd_horas !== null ? Number(it.qtd_horas) : null,
    valorHora: it.valor_hora !== null ? Number(it.valor_hora) : null,
    ordem: it.ordem || 0,
  };
}

// só os itens "folha" (sem filhos) somam de verdade — um item com filhos
// não tem qtd_horas/valor_hora próprios, o valor dele já É a soma deles
function calcularTotaisOrcamento(itens: any[]) {
  const temFilhos = new Set(itens.filter((it) => it.item_pai_id).map((it) => it.item_pai_id));
  let totalHoras = 0, totalValor = 0;
  itens.forEach((it) => {
    if (temFilhos.has(it.id)) return;
    const horas = Number(it.qtd_horas) || 0;
    totalHoras += horas;
    totalValor += horas * (Number(it.valor_hora) || 0);
  });
  return { totalHoras, totalValor };
}

function orcamentoParaApi(o: any, totalHoras: number, totalValor: number) {
  return {
    id: o.id, numero: o.numero, cliente: o.cliente, assunto: o.assunto || '',
    termoReferencia: o.termo_referencia || '',
    responsavel: o.responsavel || '', validade: o.validade || '', dataAceite: o.data_aceite || '',
    condicoes: o.condicoes || '',
    status: o.status || 'RASCUNHO', criadoPor: o.criado_por || '', criadoEm: o.criado_em,
    empresaId: o.empresa_id || '', totalHoras, totalValor,
  };
}

async function gerarNumeroOrcamento(empresaId?: string): Promise<string> {
  const ano = new Date().getFullYear();
  let query = db.from('orcamentos').select('numero').ilike('numero', `${ano}-%`);
  if (empresaId) query = query.eq('empresa_id', empresaId);
  const { data } = await query;
  const seq = (data || []).length + 1;
  return `${ano}-${String(seq).padStart(3, '0')}`;
}

async function acaoListarOrcamentos(req: any) {
  const { data: conta } = await db.from('contas').select('perfil,admin_cliente,cliente_id').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: true, orcamentos: [] };
  const podeGerenciar = conta.perfil === 'ADMIN' || conta.perfil === 'ATENDENTE';
  // administrador do cliente só acompanha os orçamentos feitos pro próprio
  // cliente, sem poder criar/editar/excluir (igual Projetos/Atividades)
  if (!podeGerenciar && !(conta.perfil === 'USUARIO' && conta.admin_cliente && conta.cliente_id)) return { ok: true, orcamentos: [] };

  let query = db.from('orcamentos').select('*').order('criado_em', { ascending: false });
  if (req.empresaId) query = query.eq('empresa_id', req.empresaId);
  if (!podeGerenciar) {
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo) return { ok: true, orcamentos: [] };
    query = query.eq('cliente', clienteInfo.nome);
  }
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  const orcamentos = data || [];
  if (orcamentos.length === 0) return { ok: true, orcamentos: [] };

  const { data: todosItens } = await db.from('orcamento_itens').select('*').in('orcamento_id', orcamentos.map((o: any) => o.id));
  const itensPorOrcamento: Record<string, any[]> = {};
  (todosItens || []).forEach((it: any) => { (itensPorOrcamento[it.orcamento_id] = itensPorOrcamento[it.orcamento_id] || []).push(it); });

  return {
    ok: true,
    orcamentos: orcamentos.map((o: any) => {
      const { totalHoras, totalValor } = calcularTotaisOrcamento(itensPorOrcamento[o.id] || []);
      return orcamentoParaApi(o, totalHoras, totalValor);
    }),
  };
}

async function acaoObterOrcamento(req: any) {
  const { data: conta } = await db.from('contas').select('perfil,admin_cliente,cliente_id').eq('id', req.contaId).maybeSingle();
  if (!conta) return { ok: false, erro: 'Sem permissão pra acessar orçamentos.' };
  const podeGerenciar = conta.perfil === 'ADMIN' || conta.perfil === 'ATENDENTE';
  if (!podeGerenciar && !(conta.perfil === 'USUARIO' && conta.admin_cliente && conta.cliente_id)) return { ok: false, erro: 'Sem permissão pra acessar orçamentos.' };
  if (!req.id) return { ok: false, erro: 'Orçamento não informado.' };
  const { data: o } = await db.from('orcamentos').select('*').eq('id', req.id).maybeSingle();
  if (!o) return { ok: false, erro: 'Orçamento não encontrado.' };
  if (!podeGerenciar) {
    const { data: clienteInfo } = await db.from('clientes').select('nome').eq('id', conta.cliente_id).maybeSingle();
    if (!clienteInfo || clienteInfo.nome !== o.cliente) return { ok: false, erro: 'Você não tem permissão pra ver esse orçamento.' };
  }
  const { data: itens, error } = await db.from('orcamento_itens').select('*').eq('orcamento_id', req.id).order('ordem');
  if (error) return { ok: false, erro: error.message };
  const { totalHoras, totalValor } = calcularTotaisOrcamento(itens || []);
  return { ok: true, orcamento: orcamentoParaApi(o, totalHoras, totalValor), itens: (itens || []).map(orcamentoItemParaApi) };
}

// cria ou atualiza o orçamento inteiro de uma vez (cabeçalho + itens) — os
// itens são sempre apagados e recriados (lista curta, mais simples e mais
// seguro que calcular o diff). Cada item chega com um "tempId" só pra essa
// requisição (não é o id de verdade) — serve pra um subitem conseguir
// referenciar o pai antes dele existir de fato no banco.
async function acaoSalvarOrcamento(req: any) {
  if (!(await podeGerenciarOrcamento(req.contaId))) return { ok: false, erro: 'Sem permissão pra gerenciar orçamentos.' };
  if (!req.cliente) return { ok: false, erro: 'Escolha um cliente.' };
  const itensReq = Array.isArray(req.itens) ? req.itens.filter((it: any) => String(it.descricao || '').trim()) : [];
  if (itensReq.length === 0) return { ok: false, erro: 'Adicione pelo menos um item.' };

  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const ehNovo = !req.id;
  const orcamentoId = req.id || gerarId();
  const numero = ehNovo ? await gerarNumeroOrcamento(req.empresaId) : req.numero;

  if (ehNovo) {
    const registro = {
      id: orcamentoId, numero, cliente: req.cliente, assunto: req.assunto || '',
      termo_referencia: req.termoReferencia || '',
      responsavel: req.responsavel || (conta ? conta.nome : ''), validade: req.validade || null,
      data_aceite: req.dataAceite || null,
      condicoes: req.condicoes || '', status: req.status || 'RASCUNHO',
      criado_por: conta ? conta.nome : '', empresa_id: req.empresaId || null,
    };
    const { error } = await db.from('orcamentos').insert(registro);
    if (error) return { ok: false, erro: error.message };
  } else {
    const registro = {
      cliente: req.cliente, assunto: req.assunto || '', termo_referencia: req.termoReferencia || '',
      responsavel: req.responsavel || '', validade: req.validade || null, data_aceite: req.dataAceite || null,
      condicoes: req.condicoes || '', status: req.status || 'RASCUNHO',
    };
    const { error } = await db.from('orcamentos').update(registro).eq('id', orcamentoId);
    if (error) return { ok: false, erro: error.message };
  }

  const idPorTemp: Record<string, string> = {};
  itensReq.forEach((it: any) => { idPorTemp[it.tempId] = gerarId(); });
  const registrosItens = itensReq.map((it: any, i: number) => ({
    id: idPorTemp[it.tempId], orcamento_id: orcamentoId,
    item_pai_id: it.itemPaiTempId ? (idPorTemp[it.itemPaiTempId] || null) : null,
    descricao: it.descricao, ordem: i,
    qtd_horas: (it.qtdHoras !== '' && it.qtdHoras != null) ? Number(it.qtdHoras) : null,
    valor_hora: (it.valorHora !== '' && it.valorHora != null) ? Number(it.valorHora) : null,
  }));

  await db.from('orcamento_itens').delete().eq('orcamento_id', orcamentoId);
  const { error: erroItens } = await db.from('orcamento_itens').insert(registrosItens);
  if (erroItens) return { ok: false, erro: erroItens.message };

  return { ok: true, id: orcamentoId, numero };
}

async function acaoRemoverOrcamento(req: any) {
  if (!(await podeGerenciarOrcamento(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover orçamentos.' };
  await db.from('orcamentos').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- anexos do orçamento — tabela própria (orcamento_anexos) ---------- */
async function acaoListarAnexosOrcamento(req: any) {
  if (!req.orcamentoId) return { ok: false, erro: 'Orçamento não informado.' };
  const { data, error } = await db.from('orcamento_anexos').select('*').eq('orcamento_id', req.orcamentoId).order('criado_em');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, anexos: (data || []).map((a: any) => ({ id: a.id, orcamentoId: a.orcamento_id, nome: a.nome, url: a.url })) };
}

async function acaoAdicionarAnexoOrcamento(req: any) {
  if (!(await podeGerenciarOrcamento(req.contaId))) return { ok: false, erro: 'Sem permissão pra anexar arquivos.' };
  if (!req.orcamentoId) return { ok: false, erro: 'Orçamento não informado.' };
  try {
    const salvo = await salvarAnexo(req.base64, req.tipo, req.nome);
    const registro = { id: gerarId(), orcamento_id: req.orcamentoId, nome: salvo.nome, url: salvo.url };
    const { error } = await db.from('orcamento_anexos').insert(registro);
    if (error) return { ok: false, erro: error.message };
    return { ok: true, anexo: { id: registro.id, orcamentoId: req.orcamentoId, nome: registro.nome, url: registro.url } };
  } catch (e) {
    return { ok: false, erro: 'Não foi possível enviar o anexo.' };
  }
}

async function acaoRemoverAnexoOrcamento(req: any) {
  if (!(await podeGerenciarOrcamento(req.contaId))) return { ok: false, erro: 'Sem permissão pra remover anexos.' };
  await db.from('orcamento_anexos').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- histórico ---------- */
async function registrarHistorico(atendimentoId: string, descricao: string) {
  await db.from('historico').insert({ id: gerarId(), atendimento_id: atendimentoId, descricao });
}
async function acaoListarHistorico(req: any) {
  const { data } = await db.from('historico').select('*').eq('atendimento_id', req.atendimentoId).order('data_hora');
  return { ok: true, historico: (data || []).map(historicoParaApi) };
}

// Vínculos entre chamados: cada linha na tabela "vinculos" é uma ligação
// entre dois atendimentos (não tem "pai"/"filho" — a ligação vale pros dois
// lados). Devolve todos os atendimentos ligados a este, com a soma das
// horas de todo mundo — sem gravar total em lugar nenhum, calcula na hora.
async function acaoListarVinculados(req: any) {
  const { data: atual } = await db.from('atendimentos').select('id,qtd').eq('id', req.atendimentoId).maybeSingle();
  if (!atual) return { ok: false, erro: 'Atendimento não encontrado.' };

  const [{ data: comoA }, { data: comoB }] = await Promise.all([
    db.from('vinculos').select('id,atendimento_b').eq('atendimento_a', req.atendimentoId),
    db.from('vinculos').select('id,atendimento_a').eq('atendimento_b', req.atendimentoId),
  ]);

  const ligacoes = [
    ...(comoA || []).map((v: any) => ({ vinculoId: v.id, outroId: v.atendimento_b })),
    ...(comoB || []).map((v: any) => ({ vinculoId: v.id, outroId: v.atendimento_a })),
  ];

  let vinculados: any[] = [];
  if (ligacoes.length > 0) {
    const ids = ligacoes.map((l) => l.outroId);
    const { data } = await db.from('atendimentos').select('id,data,cliente,usuario,detalhe,qtd,status').in('id', ids);
    vinculados = (data || []).map((r: any) => ({ ...r, vinculoId: ligacoes.find((l) => l.outroId === r.id)?.vinculoId }));
  }

  const horasVinculados = vinculados.reduce((s: number, r: any) => s + Number(r.qtd || 0), 0);

  return {
    ok: true,
    vinculados,
    horasProprio: Number(atual.qtd || 0),
    horasTotais: Number(atual.qtd || 0) + horasVinculados,
  };
}

async function acaoAdicionarVinculo(req: any) {
  if (!req.atendimentoId || !req.outroId) return { ok: false, erro: 'Selecione um chamado.' };
  if (String(req.atendimentoId) === String(req.outroId)) return { ok: false, erro: 'Um chamado não pode se vincular a si mesmo.' };

  const { data: existente, error: erroSelect } = await db.from('vinculos').select('id')
    .or(`and(atendimento_a.eq.${req.atendimentoId},atendimento_b.eq.${req.outroId}),and(atendimento_a.eq.${req.outroId},atendimento_b.eq.${req.atendimentoId})`);
  if (erroSelect) return { ok: false, erro: erroSelect.message };
  if (existente && existente.length > 0) return { ok: false, erro: 'Esses chamados já estão vinculados.' };

  const { error } = await db.from('vinculos').insert({ id: gerarId(), atendimento_a: req.atendimentoId, atendimento_b: req.outroId });
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverVinculo(req: any) {
  await db.from('vinculos').delete().eq('id', req.id);
  return { ok: true };
}

// Altera o status de vários atendimentos de uma vez (admin ou atendente).
// Registra uma entrada de histórico por atendimento que realmente mudou.
async function acaoAlterarStatusEmMassa(req: any) {
  const { data: conta, error: erroConta } = await db.from('contas').select('perfil,nome').eq('id', req.contaId).maybeSingle();
  if (erroConta) return { ok: false, erro: 'Erro ao verificar permissão: ' + erroConta.message };
  if (!conta || (conta.perfil !== 'ADMIN' && conta.perfil !== 'ATENDENTE')) {
    return { ok: false, erro: 'Sem permissão pra alterar status em massa.' };
  }

  const ids: string[] = Array.isArray(req.ids) ? req.ids : [];
  if (ids.length === 0) return { ok: false, erro: 'Nenhum atendimento selecionado.' };
  if (!req.novoStatus) return { ok: false, erro: 'Escolha um status.' };

  const { data: atuais, error: erroSelect } = await db.from('atendimentos').select('id,status,data_prevista,solucao').in('id', ids);
  if (erroSelect) return { ok: false, erro: 'Erro ao ler atendimentos: ' + erroSelect.message };

  let atualizados = 0, semSolucao = 0;
  const idsAtualizados: string[] = [];
  for (const a of atuais || []) {
    if (a.status === req.novoStatus) continue;
    // fechar (EM VALIDAÇÃO/CONCLUÍDO) sem solução não é permitido nem em
    // massa — só via movimentação de finalização, atendimento por atendimento
    if (STATUS_FECHAMENTO.has(req.novoStatus) && !String(a.solucao || '').trim()) { semSolucao++; continue; }
    const atualizacao: Record<string, unknown> = { status: req.novoStatus };
    // Data Final (Prevista) some auto-preenchida com hoje quando o chamado vira
    // CONCLUÍDO sem ela ter sido informada (fica só como registro de quando fechou)
    if (req.novoStatus === 'CONCLUÍDO' && !a.data_prevista) atualizacao.data_prevista = dataAtualIso();
    const { error } = await db.from('atendimentos').update(atualizacao).eq('id', a.id);
    if (!error) {
      atualizados++;
      idsAtualizados.push(a.id);
      await registrarHistorico(a.id, `Status alterado de ${a.status} para ${req.novoStatus} (alteração em massa por ${conta.nome})`);
    }
  }

  // devolve só as linhas que de fato mudaram (já no formato do front), pra
  // dar pra atualizar o array local em memória sem rebuscar a tabela
  // inteira de atendimentos de novo — ver patchAtendimentosLocal no app.js
  const atendimentosAtualizados = await Promise.all(idsAtualizados.map(id => atendimentoUnicoParaFrontend(id, req.contaId)));
  return { ok: true, total: ids.length, atualizados, semSolucao, atendimentos: atendimentosAtualizados.filter(Boolean) };
}

/* ---------- mensagens (bate-papo) ---------- */
async function acaoListarMensagens(req: any) {
  const { data } = await db.from('mensagens').select('*').eq('atendimento_id', req.atendimentoId).order('data_hora');
  return { ok: true, mensagens: (data || []).map(mensagemParaApi) };
}
async function acaoEnviarMensagem(req: any) {
  if (!req.atendimentoId || !String(req.texto || '').trim()) return { ok: false, erro: 'Mensagem vazia.' };
  const texto = String(req.texto).trim();
  await db.from('mensagens').insert({
    id: gerarId(), atendimento_id: req.atendimentoId, autor_nome: req.autorNome,
    autor_perfil: req.autorPerfil, texto,
  });
  await notificarNovaMensagem(req.atendimentoId, req.autorNome, req.autorPerfil, texto);
  return { ok: true };
}

/* ---------- contas (atendentes / usuários) ---------- */
async function acaoAddConta(req: any, perfil: string) {
  const menu = perfil === 'USUARIO' ? 'cadastros.usuarios' : 'cadastros.atendentes';
  if (!(await podeAgir(req.contaId, menu, 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar contas.' };
  const { data: existente } = await db.from('contas').select('id').ilike('login', req.login).maybeSingle();
  if (existente) return { ok: false, erro: 'Esse login já existe.' };
  const conta = {
    id: gerarId(), nome: req.nome, login: req.login, senha: req.senha, perfil,
    cliente_id: req.clienteId || null, email: req.email || '', telefone: req.telefone || '',
    admin_cliente: !!req.adminCliente,
    // só faz sentido pra ATENDENTE — usuário tem seu próprio flag (admin_cliente)
    eh_administrador: perfil === 'ATENDENTE' ? !!req.ehAdministrador : false,
  };
  const { error } = await db.from('contas').insert(conta);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, conta: contaParaApi(conta) };
}

async function acaoAtualizarConta(req: any) {
  const { data: existente } = await db.from('contas').select('*').eq('id', req.id).maybeSingle();
  if (!existente) return { ok: false, erro: 'Conta não encontrada.' };
  const menu = existente.perfil === 'USUARIO' ? 'cadastros.usuarios' : 'cadastros.atendentes';
  if (!(await podeAgir(req.contaId, menu, 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar essa conta.' };

  if (String(req.login).toLowerCase() !== String(existente.login).toLowerCase()) {
    const { data: outraConta } = await db.from('contas').select('id').ilike('login', req.login).neq('id', req.id).maybeSingle();
    if (outraConta) return { ok: false, erro: 'Esse login já existe.' };
  }

  const atualizado: any = {
    nome: req.nome, login: req.login,
    cliente_id: req.clienteId !== undefined ? req.clienteId : existente.cliente_id,
    email: req.email !== undefined ? req.email : existente.email,
    telefone: req.telefone !== undefined ? req.telefone : existente.telefone,
    admin_cliente: req.adminCliente !== undefined ? !!req.adminCliente : existente.admin_cliente,
    eh_administrador: req.ehAdministrador !== undefined ? !!req.ehAdministrador : existente.eh_administrador,
  };
  if (req.senha) atualizado.senha = req.senha; // em branco = mantém a senha atual

  const { error } = await db.from('contas').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

// Troca de senha feita pelo próprio usuário (admin, atendente ou usuário
// solicitante) — exige a senha atual certa, diferente da edição pelo admin
// em Cadastros (que não pede a senha atual).
async function acaoAlterarMinhaSenha(req: any) {
  const { data: conta, error: erroSelect } = await db.from('contas').select('*').eq('id', req.contaId).maybeSingle();
  if (erroSelect) return { ok: false, erro: erroSelect.message };
  if (!conta) return { ok: false, erro: 'Conta não encontrada.' };
  if (String(conta.senha) !== String(req.senhaAtual)) return { ok: false, erro: 'Senha atual incorreta.' };
  if (!req.novaSenha || String(req.novaSenha).length < 4) return { ok: false, erro: 'A nova senha precisa ter pelo menos 4 caracteres.' };

  const { error } = await db.from('contas').update({ senha: req.novaSenha }).eq('id', req.contaId);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRemoverConta(req: any) {
  const { data: existente } = await db.from('contas').select('perfil').eq('id', req.id).maybeSingle();
  if (!existente) return { ok: false, erro: 'Conta não encontrada.' };
  const menu = existente.perfil === 'USUARIO' ? 'cadastros.usuarios' : 'cadastros.atendentes';
  if (!(await podeAgir(req.contaId, menu, 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover essa conta.' };
  await db.from('contas').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- perfis de acesso (menus x visualizar/editar/excluir/inserir) ---------- */
async function acaoListarPerfisAcesso(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.perfisacesso', 'visualizar'))) return { ok: false, erro: 'Você não tem permissão para ver os perfis de acesso.' };
  const [{ data: perfisRaw, error }, { data: permissoesRaw }, { data: paineisRaw }] = await Promise.all([
    db.from('perfis_acesso').select('*').order('nome'),
    db.from('perfil_acesso_permissoes').select('*'),
    db.from('perfil_acesso_paineis').select('*'),
  ]);
  if (error) return { ok: false, erro: error.message };
  const perfis = (perfisRaw || []).map((p: any) => {
    const permissoes = permissaoVaziaPorMenu();
    (permissoesRaw || []).filter((pp: any) => pp.perfil_id === p.id).forEach((pp: any) => {
      permissoes[pp.menu] = { visualizar: !!pp.visualizar, editar: !!pp.editar, excluir: !!pp.excluir, inserir: !!pp.inserir };
    });
    const painelIds = (paineisRaw || []).filter((pp: any) => pp.perfil_id === p.id).map((pp: any) => pp.painel_id);
    return { id: p.id, nome: p.nome, permissoes, painelIds };
  });
  return { ok: true, perfis };
}

async function acaoSalvarPerfilAcesso(req: any) {
  const campo = req.id ? 'editar' : 'inserir';
  if (!(await podeAgir(req.contaId, 'cadastros.perfisacesso', campo))) return { ok: false, erro: 'Você não tem permissão para gerenciar perfis de acesso.' };
  const nome = String(req.nome || '').trim();
  if (!nome) return { ok: false, erro: 'Dê um nome ao perfil.' };
  const permissoes = req.permissoes || {};

  const id = req.id || gerarId();
  if (req.id) {
    const { error } = await db.from('perfis_acesso').update({ nome }).eq('id', id);
    if (error) return { ok: false, erro: error.message };
    await db.from('perfil_acesso_permissoes').delete().eq('perfil_id', id);
    await db.from('perfil_acesso_paineis').delete().eq('perfil_id', id);
  } else {
    const { error } = await db.from('perfis_acesso').insert({ id, nome });
    if (error) return { ok: false, erro: error.message };
  }

  const linhas = MENUS_PERFIL_ACESSO.map((menu) => {
    const p = permissoes[menu] || {};
    return {
      id: gerarId(), perfil_id: id, menu,
      visualizar: !!p.visualizar, editar: !!p.editar, excluir: !!p.excluir, inserir: !!p.inserir,
    };
  });
  const { error: erroPermissoes } = await db.from('perfil_acesso_permissoes').insert(linhas);
  if (erroPermissoes) return { ok: false, erro: erroPermissoes.message };

  const painelIds: string[] = Array.isArray(req.painelIds) ? req.painelIds : [];
  if (painelIds.length > 0) {
    const linhasPaineis = painelIds.map((painelId) => ({ id: gerarId(), perfil_id: id, painel_id: painelId }));
    const { error: erroPaineis } = await db.from('perfil_acesso_paineis').insert(linhasPaineis);
    if (erroPaineis) return { ok: false, erro: erroPaineis.message };
  }

  return { ok: true, id };
}

async function acaoRemoverPerfilAcesso(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.perfisacesso', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover perfis de acesso.' };
  await db.from('perfis_acesso').delete().eq('id', req.id);
  return { ok: true };
}

// substitui por completo os perfis vinculados à conta alvo (mais simples
// e previsível do que calcular um diff — a tela sempre manda a lista
// completa de perfis marcados no momento de salvar)
async function acaoVincularPerfisConta(req: any) {
  if (!req.contaAlvoId) return { ok: false, erro: 'Conta não informada.' };
  const { data: contaAlvo } = await db.from('contas').select('perfil').eq('id', req.contaAlvoId).maybeSingle();
  const menu = (contaAlvo && contaAlvo.perfil === 'USUARIO') ? 'cadastros.usuarios' : 'cadastros.atendentes';
  if (!(await podeAgir(req.contaId, menu, 'editar'))) return { ok: false, erro: 'Você não tem permissão para vincular perfis de acesso.' };
  const perfilIds: string[] = Array.isArray(req.perfilIds) ? req.perfilIds : [];

  const { error: erroDelete } = await db.from('conta_perfis_acesso').delete().eq('conta_id', req.contaAlvoId);
  if (erroDelete) return { ok: false, erro: erroDelete.message };
  if (perfilIds.length > 0) {
    const linhas = perfilIds.map((perfilId) => ({ id: gerarId(), conta_id: req.contaAlvoId, perfil_id: perfilId }));
    const { error: erroInsert } = await db.from('conta_perfis_acesso').insert(linhas);
    if (erroInsert) return { ok: false, erro: erroInsert.message };
  }
  return { ok: true };
}

// liberação de painéis DIRETO numa conta (independente dos perfis de
// acesso vinculados a ela) — mesmo padrão substitui-tudo de
// acaoVincularPerfisConta/acaoVincularEmpresasConta
async function acaoVincularPaineisConta(req: any) {
  if (!req.contaAlvoId) return { ok: false, erro: 'Conta não informada.' };
  const { data: contaAlvo } = await db.from('contas').select('perfil').eq('id', req.contaAlvoId).maybeSingle();
  const menu = (contaAlvo && contaAlvo.perfil === 'USUARIO') ? 'cadastros.usuarios' : 'cadastros.atendentes';
  if (!(await podeAgir(req.contaId, menu, 'editar'))) return { ok: false, erro: 'Você não tem permissão para vincular painéis.' };
  const painelIds: string[] = Array.isArray(req.painelIds) ? req.painelIds : [];

  const { error: erroDelete } = await db.from('conta_paineis').delete().eq('conta_id', req.contaAlvoId);
  if (erroDelete) return { ok: false, erro: erroDelete.message };
  if (painelIds.length > 0) {
    const linhas = painelIds.map((painelId) => ({ id: gerarId(), conta_id: req.contaAlvoId, painel_id: painelId }));
    const { error: erroInsert } = await db.from('conta_paineis').insert(linhas);
    if (erroInsert) return { ok: false, erro: erroInsert.message };
  }
  return { ok: true };
}

/* ---------- empresas (multi-empresa) ---------- */
async function acaoSalvarEmpresa(req: any) {
  const campo = req.id ? 'editar' : 'inserir';
  if (!(await podeAgir(req.contaId, 'cadastros.empresas', campo))) return { ok: false, erro: 'Você não tem permissão para gerenciar empresas.' };
  const nome = String(req.nome || '').trim();
  if (!nome) return { ok: false, erro: 'Dê um nome à empresa.' };

  const registro = {
    nome, nome_fantasia: req.nomeFantasia || '', cnpj: req.cnpj || '', endereco: req.endereco || '',
    telefone: req.telefone || '', email: req.email || '', cidade: req.cidade || '', cnae: req.cnae || '',
    inscricao_municipal: req.inscricaoMunicipal || '', inscricao_estadual: req.inscricaoEstadual || '',
    logo_url: req.logoUrl || '', horas_validacao_automatica: Number(req.horasValidacaoAutomatica) || 48,
  };

  const id = req.id || gerarId();
  // só uma empresa pode ser a padrão (aparece na tela de login) — marcar
  // uma nova como padrão tira a marca de quem era antes
  if (req.padrao) await db.from('empresas').update({ padrao: false }).neq('id', id);

  if (req.id) {
    const { error } = await db.from('empresas').update({ ...registro, padrao: !!req.padrao }).eq('id', id);
    if (error) return { ok: false, erro: error.message };
  } else {
    const { error } = await db.from('empresas').insert({ id, ...registro, padrao: !!req.padrao });
    if (error) return { ok: false, erro: error.message };
  }
  return { ok: true, id };
}

async function acaoRemoverEmpresa(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.empresas', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover empresas.' };
  const { data: emUso } = await db.from('clientes').select('id').eq('empresa_id', req.id).limit(1);
  if (emUso && emUso.length) return { ok: false, erro: 'Essa empresa tem clientes vinculados — mova ou remova os clientes antes.' };
  await db.from('empresas').delete().eq('id', req.id);
  return { ok: true };
}

// mesmo padrão de acaoVincularPerfisConta: substitui por completo a lista
// de empresas vinculadas à conta alvo (atendente/admin)
async function acaoVincularEmpresasConta(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.atendentes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para vincular empresas.' };
  if (!req.contaAlvoId) return { ok: false, erro: 'Conta não informada.' };
  const empresaIds: string[] = Array.isArray(req.empresaIds) ? req.empresaIds : [];

  const { error: erroDelete } = await db.from('conta_empresas').delete().eq('conta_id', req.contaAlvoId);
  if (erroDelete) return { ok: false, erro: erroDelete.message };
  if (empresaIds.length > 0) {
    const linhas = empresaIds.map((empresaId) => ({ id: gerarId(), conta_id: req.contaAlvoId, empresa_id: empresaId }));
    const { error: erroInsert } = await db.from('conta_empresas').insert(linhas);
    if (erroInsert) return { ok: false, erro: erroInsert.message };
  }
  return { ok: true };
}

/* ---------- integração TomTicket (ver tomticket-webhook) ---------- */
async function acaoRemoverTomticketErro(req: any) {
  if (!(await podeAgir(req.contaId, 'utilitarios.tomticket', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para gerenciar isso.' };
  await db.from('tomticket_erros').delete().eq('id', req.id);
  return { ok: true };
}
// liga/desliga a importação automática e os valores usados nela (cliente
// padrão, tipo do atendimento gerado, empresa vinculada) — o token da API
// e o segredo do webhook continuam só nas Secrets da function
// tomticket-webhook, nunca por aqui, por segurança
async function acaoSalvarConfigTomticket(req: any) {
  if (!(await podeAgir(req.contaId, 'utilitarios.tomticket', 'editar'))) return { ok: false, erro: 'Você não tem permissão para alterar as configurações do TomTicket.' };
  const registro = {
    id: 'default',
    ativo: !!req.ativo,
    cliente_padrao: String(req.clientePadrao || 'CORAL').trim(),
    tipo_atendimento: String(req.tipoAtendimento || 'TOMTICKET').trim(),
    empresa_id: req.empresaId || null,
    atualizado_em: new Date().toISOString(),
  };
  const { error } = await db.from('tomticket_config').upsert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

/* ---------- cadastros simples (clientes, tipos, módulos, sub módulos, status) ---------- */
async function acaoAddSimples(tabela: string, menu: string, req: any) {
  if (!(await podeAgir(req.contaId, menu, 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar isso.' };
  const registro = { id: gerarId(), nome: req.nome };
  const { error } = await db.from(tabela).insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro };
}
async function acaoRemoverSimples(tabela: string, menu: string, req: any) {
  if (!(await podeAgir(req.contaId, menu, 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover isso.' };
  await db.from(tabela).delete().eq('id', req.id);
  return { ok: true };
}

// módulo agora pertence a um Segmento (taxonomia Segmento > Módulo >
// Rotina) — precisa de campo extra, por isso não usa mais acaoAddSimples
async function acaoAddModulo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.modulos', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar isso.' };
  const registro = { id: gerarId(), nome: req.nome, segmento_id: req.segmentoId || null };
  const { error } = await db.from('modulos').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: moduloParaApi(registro) };
}
async function acaoAtualizarModulo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.modulos', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar isso.' };
  if (!req.id) return { ok: false, erro: 'Módulo não informado.' };
  const { error } = await db.from('modulos').update({ nome: req.nome, segmento_id: req.segmentoId || null }).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
// rotina (submódulo) pertence a um Módulo — mesma ideia
async function acaoAddSubModulo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.submodulos', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar isso.' };
  const registro = { id: gerarId(), nome: req.nome, modulo_id: req.moduloId || null };
  const { error } = await db.from('submodulos').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: submoduloParaApi(registro) };
}
async function acaoAtualizarSubModulo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.submodulos', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar isso.' };
  if (!req.id) return { ok: false, erro: 'Rotina não informada.' };
  const { error } = await db.from('submodulos').update({ nome: req.nome, modulo_id: req.moduloId || null }).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
const TIPOS_CATEGORIA_FINANCEIRA_VALIDOS = new Set(['RECEITA', 'DESPESA']);
// categoria financeira (Aluguel, Consultoria, Assinatura de software...) —
// cadastro simples igual Segmento/Tipo, só que com "tipo" a mais (RECEITA
// ou DESPESA) pra filtrar certo no formulário de lançamento
async function acaoAddCategoriaFinanceira(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.categoriasfinanceiras', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar isso.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Informe o nome da categoria.' };
  const registro = {
    id: gerarId(), nome: req.nome,
    tipo: TIPOS_CATEGORIA_FINANCEIRA_VALIDOS.has(req.tipo) ? req.tipo : 'DESPESA',
    empresa_id: req.empresaId || null,
  };
  const { error } = await db.from('categorias_financeiras').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: categoriaFinanceiraParaApi(registro) };
}
async function acaoAtualizarCategoriaFinanceira(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.categoriasfinanceiras', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar isso.' };
  if (!req.id) return { ok: false, erro: 'Categoria não informada.' };
  const atualizado: any = {};
  if (req.nome !== undefined) atualizado.nome = req.nome;
  if (req.tipo !== undefined && TIPOS_CATEGORIA_FINANCEIRA_VALIDOS.has(req.tipo)) atualizado.tipo = req.tipo;
  const { error } = await db.from('categorias_financeiras').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRemoverCategoriaFinanceira(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.categoriasfinanceiras', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover isso.' };
  await db.from('categorias_financeiras').delete().eq('id', req.id);
  return { ok: true };
}

async function acaoRemoverCliente(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.clientes', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover clientes.' };
  await db.from('clientes').delete().eq('id', req.id);
  await db.from('valores').delete().eq('cliente_id', req.id);
  await db.from('contas').delete().eq('perfil', 'USUARIO').eq('cliente_id', req.id);
  return { ok: true };
}
const TIPOS_CLIENTE_VALIDOS = new Set(['CLIENTE', 'FORNECEDOR', 'AMBOS']);
async function acaoAddCliente(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.clientes', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar clientes.' };
  if (!req.empresaId) return { ok: false, erro: 'Escolha uma empresa antes de cadastrar um cliente.' };
  const registro: any = {
    id: gerarId(), nome: req.nome, cnpj: req.cnpj || '', nome_fantasia: req.nomeFantasia || '', endereco: req.endereco || '', logo_url: req.logoUrl || '',
    meta_mensal: Number(req.metaMensal) || 0, empresa_id: req.empresaId,
    tipo: TIPOS_CLIENTE_VALIDOS.has(req.tipo) ? req.tipo : 'CLIENTE',
    rm_url: req.rmUrl || '', rm_usuario: req.rmUsuario || '',
  };
  if (req.rmSenha) registro.rm_senha_cifrada = await cifrarRmSenha(req.rmSenha);
  const { error } = await db.from('clientes').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: clienteParaApi(registro) };
}
async function acaoAtualizarCliente(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.clientes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar clientes.' };
  if (!req.id) return { ok: false, erro: 'Cliente não informado.' };
  const atualizado: any = {};
  if (req.nome !== undefined) atualizado.nome = req.nome;
  if (req.cnpj !== undefined) atualizado.cnpj = req.cnpj;
  if (req.nomeFantasia !== undefined) atualizado.nome_fantasia = req.nomeFantasia;
  if (req.endereco !== undefined) atualizado.endereco = req.endereco;
  if (req.logoUrl !== undefined) atualizado.logo_url = req.logoUrl;
  if (req.metaMensal !== undefined) atualizado.meta_mensal = Number(req.metaMensal) || 0;
  if (req.empresaId) atualizado.empresa_id = req.empresaId;
  if (req.tipo !== undefined && TIPOS_CLIENTE_VALIDOS.has(req.tipo)) atualizado.tipo = req.tipo;
  if (req.rmUrl !== undefined) atualizado.rm_url = req.rmUrl;
  if (req.rmUsuario !== undefined) atualizado.rm_usuario = req.rmUsuario;
  // a senha só é regravada quando a tela manda uma nova (campo em branco =
  // "mantém a que já tá salva" — nunca aceitamos apagar só porque o campo
  // voltou vazio, já que a senha nunca é reexibida pra poder ser "mantida")
  if (req.rmSenha) atualizado.rm_senha_cifrada = await cifrarRmSenha(req.rmSenha);
  const { error } = await db.from('clientes').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
/* ---------- Relatórios Gerenciais TOTVS RM: cadastro das Consultas SQL
   (Código da Sentença/Coligada/Sistema/Parâmetros) + execução via RM ---------- */
// "slug" nessa tabela é só um resquício histórico (não é mais usado pra
// nada) — quem decide se uma consulta alimenta o Painel de Recebíveis
// (tela especial, lógica de negócio fixa) ou um Painel genérico novo é o
// cadastro de Painéis (rm_paineis.consultas), não mais o slug da consulta.
// Um cliente agora pode ter QUANTAS consultas quiser (o unique antigo de
// (cliente_id, slug) foi removido na migration).
async function acaoAddRmRelatorioGerencial(req: any) {
  if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.cadastro', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar consultas SQL.' };
  if (!req.clienteId) return { ok: false, erro: 'Escolha o cliente — a sentença/coligada/sistema são da conexão RM de cada cliente.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Informe o nome da consulta.' };
  if (!req.codigoSentenca || !String(req.codigoSentenca).trim()) return { ok: false, erro: 'Informe o código da sentença.' };
  const registro = {
    id: gerarId(), nome: req.nome, codigo_sentenca: req.codigoSentenca,
    coligada: req.coligada || '1', sistema: (req.sistema || 'G').toUpperCase(), parametros: req.parametros || '',
    empresa_id: req.empresaId || null, cliente_id: req.clienteId,
  };
  const { error } = await db.from('rm_relatorios_gerenciais').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: rmRelatorioGerencialParaApi(registro) };
}
async function acaoAtualizarRmRelatorioGerencial(req: any) {
  if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.cadastro', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar consultas SQL.' };
  if (!req.id) return { ok: false, erro: 'Consulta não informada.' };
  const atualizado: any = {};
  if (req.nome !== undefined) atualizado.nome = req.nome;
  if (req.codigoSentenca !== undefined) atualizado.codigo_sentenca = req.codigoSentenca;
  if (req.coligada !== undefined) atualizado.coligada = req.coligada;
  if (req.sistema !== undefined) atualizado.sistema = String(req.sistema).toUpperCase();
  if (req.parametros !== undefined) atualizado.parametros = req.parametros;
  if (req.clienteId) atualizado.cliente_id = req.clienteId;
  const { error } = await db.from('rm_relatorios_gerenciais').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRemoverRmRelatorioGerencial(req: any) {
  if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.cadastro', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover relatórios gerenciais.' };
  await db.from('rm_relatorios_gerenciais').delete().eq('id', req.id);
  return { ok: true };
}

/* ---------- Tipos de Movimentação: cadastro por cliente de como GRAVAR
   um movimento no RM (CODTMV destino + credencial própria de escrita +
   template JSON do corpo) — ver schema.sql (rm_tipos_movimento) ---------- */
async function acaoAddRmTipoMovimento(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.parametros', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar tipos de movimentação.' };
  if (!req.clienteId) return { ok: false, erro: 'Escolha o cliente.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Informe o nome.' };
  if (!req.codtmvDestino || !String(req.codtmvDestino).trim()) return { ok: false, erro: 'Informe o CODTMV de destino.' };
  const registro: any = {
    id: gerarId(), cliente_id: req.clienteId, nome: req.nome, codtmv_destino: req.codtmvDestino,
    usuario: req.usuario || '', json_template: req.jsonTemplate || '', itens_array_keys: req.itensArrayKeys || '',
    data_server_name: req.dataServerName || '', xml_raiz: req.xmlRaiz || '', contexto_soap: req.contextoSoap || '',
    buscas_rm: req.buscasRm || '', status_data_server_name: req.statusDataServerName || '',
    consultas_sql: req.consultasSql || '', layout_impressao: req.layoutImpressao || '',
    colunas_produtos: req.colunasProdutos || '', grupos_produtos: req.gruposProdutos || '',
  };
  if (req.senha) registro.senha_cifrada = await cifrarRmSenha(req.senha);
  const { error } = await db.from('rm_tipos_movimento').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: rmTipoMovimentoParaApi(registro) };
}
async function acaoAtualizarRmTipoMovimento(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.parametros', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar tipos de movimentação.' };
  if (!req.id) return { ok: false, erro: 'Tipo de movimentação não informado.' };
  const atualizado: any = {};
  if (req.clienteId) atualizado.cliente_id = req.clienteId;
  if (req.nome !== undefined) atualizado.nome = req.nome;
  if (req.codtmvDestino !== undefined) atualizado.codtmv_destino = req.codtmvDestino;
  if (req.usuario !== undefined) atualizado.usuario = req.usuario;
  if (req.jsonTemplate !== undefined) atualizado.json_template = req.jsonTemplate;
  if (req.itensArrayKeys !== undefined) atualizado.itens_array_keys = req.itensArrayKeys;
  if (req.dataServerName !== undefined) atualizado.data_server_name = req.dataServerName;
  if (req.xmlRaiz !== undefined) atualizado.xml_raiz = req.xmlRaiz;
  if (req.contextoSoap !== undefined) atualizado.contexto_soap = req.contextoSoap;
  if (req.buscasRm !== undefined) atualizado.buscas_rm = req.buscasRm;
  if (req.statusDataServerName !== undefined) atualizado.status_data_server_name = req.statusDataServerName;
  if (req.consultasSql !== undefined) atualizado.consultas_sql = req.consultasSql;
  if (req.layoutImpressao !== undefined) atualizado.layout_impressao = req.layoutImpressao;
  if (req.colunasProdutos !== undefined) atualizado.colunas_produtos = req.colunasProdutos;
  if (req.gruposProdutos !== undefined) atualizado.grupos_produtos = req.gruposProdutos;
  // a senha só é regravada quando a tela manda uma nova (campo em branco =
  // "mantém a que já tá salva" — mesma regra da senha RM do cliente)
  if (req.senha) atualizado.senha_cifrada = await cifrarRmSenha(req.senha);
  const { error } = await db.from('rm_tipos_movimento').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRemoverRmTipoMovimento(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.parametros', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover tipos de movimentação.' };
  await db.from('rm_tipos_movimento').delete().eq('id', req.id);
  return { ok: true };
}

// {token} sozinho como valor de um campo troca pelo valor informado, SEMPRE
// como texto — preserva zero à esquerda em códigos (CODCFO "000175",
// CODFAB "013" etc, que são chave estrangeira no RM: perder o zero à
// esquerda faz o RM não achar o registro e rejeitar com erro de
// foreign-key). Pra campo que realmente precisa virar número (valores,
// quantidades) marque com # antes do nome: {#valorBruto} — só aí vira
// Number. {token} dentro de um texto maior só troca o trecho, sempre como
// texto — mesma convenção já usada no campo "Parâmetros" das Consultas SQL
function aplicarTokensValor(valor: any, valores: Record<string, any>): any {
  if (typeof valor === 'string') {
    const sozinho = valor.match(/^\{(#?)([^{}]+)\}$/);
    if (sozinho) {
      const numerico = sozinho[1] === '#';
      const v = valores[sozinho[2].trim()];
      if (v === undefined || v === null || v === '') return numerico ? 0 : '';
      if (!numerico) return String(v);
      const n = Number(v);
      return Number.isNaN(n) ? 0 : n;
    }
    return valor.replace(/\{#?([^{}]+)\}/g, (_m, nome) => {
      const v = valores[String(nome).trim()];
      return v === undefined || v === null ? '' : String(v);
    });
  }
  if (Array.isArray(valor)) return valor.map((v) => aplicarTokensValor(v, valores));
  if (valor && typeof valor === 'object') {
    const obj: any = {};
    for (const k of Object.keys(valor)) obj[k] = aplicarTokensValor(valor[k], valores);
    return obj;
  }
  return valor;
}
// monta o corpo real a mandar pro RM a partir do Json cadastrado no Tipo
// de Movimentação — arrays cuja chave está em itensArrayKeys (ex: TITMMOV)
// repetem o objeto-modelo 1x por item adicionado na tela (renumerando
// NSEQITMMOV quando o campo existe); os demais arrays (cabeçalho, sempre
// 1 objeto) só têm os tokens trocados pelos valores informados 1x
function montarCorpoMovimentacao(template: any, valoresHeader: Record<string, any>, itens: Record<string, any>[], itensArrayKeys: string[]): any {
  const corpo: any = {};
  for (const chave of Object.keys(template || {})) {
    const v = template[chave];
    if (Array.isArray(v) && itensArrayKeys.includes(chave)) {
      const modelo = v[0] || {};
      corpo[chave] = (itens.length ? itens : [{}]).map((item, i) => {
        const obj = aplicarTokensValor(modelo, { ...valoresHeader, ...item });
        if (Object.prototype.hasOwnProperty.call(obj, 'NSEQITMMOV')) obj.NSEQITMMOV = i + 1;
        return obj;
      });
    } else {
      corpo[chave] = aplicarTokensValor(v, valoresHeader);
    }
  }
  return corpo;
}
/* ---------- Movimentações: uma instância de "gravar no RM" a partir de
   um Tipo de Movimentação cadastrado — fica "rascunho" na nossa base até
   o usuário clicar "Enviar RM" ---------- */
async function acaoAddRmMovimentacao(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.movimentacoes', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar movimentações.' };
  if (!req.tipoMovimentoId) return { ok: false, erro: 'Escolha o tipo de movimentação.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro: any = {
    id: gerarId(), tipo_movimento_id: req.tipoMovimentoId,
    valores_header: req.valoresHeader || {}, itens: req.itens || [], status: 'rascunho',
    criado_por: conta ? conta.nome : '',
  };
  const { error } = await db.from('rm_movimentacoes').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: rmMovimentacaoParaApi(registro) };
}
async function acaoAtualizarRmMovimentacao(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.movimentacoes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar movimentações.' };
  if (!req.id) return { ok: false, erro: 'Movimentação não informada.' };
  const atualizado: any = {};
  if (req.tipoMovimentoId) atualizado.tipo_movimento_id = req.tipoMovimentoId;
  if (req.valoresHeader !== undefined) atualizado.valores_header = req.valoresHeader;
  if (req.itens !== undefined) atualizado.itens = req.itens;
  const { error } = await db.from('rm_movimentacoes').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRemoverRmMovimentacao(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.movimentacoes', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover movimentações.' };
  await db.from('rm_movimentacoes').delete().eq('id', req.id);
  return { ok: true };
}
// escapa texto pra entrar como conteúdo de uma tag XML (nome de tag nunca
// passa por aqui — só valores)
function escaparXml(v: any): string {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
// monta o XML <raiz><TMOV>...</TMOV><TITMMOV>...</TITMMOV>...</raiz> que o
// SaveRecord do wsDataServer espera — mesmo formato que o ReadRecord devolve
// (cada linha de cada "tabela" vira 1 elemento, repetido 1x por linha; não
// agrupa itens dentro de um array, cada item é um <TITMMOV> irmão)
function corpoParaXml(corpo: any, raiz: string): string {
  let xml = `<${raiz}>`;
  for (const tabela of Object.keys(corpo || {})) {
    const linhas = corpo[tabela];
    if (!Array.isArray(linhas)) continue;
    for (const linha of linhas) {
      xml += `<${tabela}>`;
      for (const campo of Object.keys(linha || {})) {
        const v = linha[campo];
        if (v === null || v === undefined) continue;
        xml += `<${campo}>${escaparXml(v)}</${campo}>`;
      }
      xml += `</${tabela}>`;
    }
  }
  xml += `</${raiz}>`;
  return xml;
}
// pega o conteúdo de <tag>...</tag> (com ou sem prefixo de namespace) numa
// resposta SOAP, e desfaz o escape de entidades (&lt; etc) pra ficar
// legível — usado pra extrair o <SaveRecordResult> de dentro do envelope
function extrairTagSoap(xmlTexto: string, tag: string): string | null {
  const m = xmlTexto.match(new RegExp(`<(?:[A-Za-z0-9_]+:)?${tag}[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${tag}>`));
  if (!m) return null;
  return m[1]
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#xD;/gi, '').replace(/&amp;/g, '&');
}
// o Contexto do wsDataServer resolve a coligada (entre outras coisas) do
// lado do RM — não é o CODCOLIGADA dentro do XML/filtro. Sem um valor fixo
// cadastrado, autentica primeiro (AutenticaAcesso usa só o Basic Auth da
// própria requisição, sem parâmetro) e usa o token que ela devolve. Usado
// tanto pra gravar (SaveRecord) quanto pra buscar (ReadView) — devolve
// também um "debug" com o que rolou nessa etapa, pra incluir no erro se a
// chamada seguinte falhar
async function resolverContextoSoap(url: string, usuario: string, senha: string, contextoFixo: string, ctl: AbortController): Promise<{ contexto: string; debug: string }> {
  if (contextoFixo) return { contexto: contextoFixo, debug: `Contexto fixo cadastrado: "${contextoFixo}".` };
  const envelopeAuth = `<?xml version="1.0" encoding="utf-8"?>\n<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://www.totvs.com/"><soap:Body><tns:AutenticaAcesso/></soap:Body></soap:Envelope>`;
  try {
    const respAuth = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: 'http://www.totvs.com/IwsBase/AutenticaAcesso',
        Authorization: 'Basic ' + btoa(`${usuario}:${senha}`),
      },
      body: envelopeAuth,
      signal: ctl.signal,
    });
    const textoAuth = await respAuth.text();
    if (respAuth.ok) {
      const contexto = extrairTagSoap(textoAuth, 'AutenticaAcessoResult') || '';
      return { contexto, debug: `AutenticaAcesso (HTTP ${respAuth.status}) devolveu: "${contexto}".` };
    }
    return { contexto: '', debug: `AutenticaAcesso falhou (HTTP ${respAuth.status}): ${textoAuth.slice(0, 300)}` };
  } catch (e: any) {
    return { contexto: '', debug: `AutenticaAcesso deu exceção: ${e?.message || e}` };
  }
}
// parser de XML bem simples (sem namespace/CDATA/comentário) — suficiente
// pro XML plano que o RM usa. Monta uma árvore {tag, filhos, texto}
type NoXml = { tag: string; filhos: NoXml[]; texto: string };
function parsearXmlSimples(xml: string): NoXml {
  let i = 0;
  function parseElemento(): NoXml {
    i++; // pula '<'
    let tag = '';
    while (i < xml.length && xml[i] !== ' ' && xml[i] !== '>' && xml[i] !== '/') { tag += xml[i]; i++; }
    while (i < xml.length && xml[i] !== '>') i++;
    const autoFechado = xml[i - 1] === '/';
    i++; // pula '>'
    const no: NoXml = { tag, filhos: [], texto: '' };
    if (autoFechado) return no;
    let textoAcumulado = '';
    while (i < xml.length) {
      if (xml[i] === '<') {
        if (xml[i + 1] === '/') {
          while (i < xml.length && xml[i] !== '>') i++;
          i++;
          break;
        } else {
          no.filhos.push(parseElemento());
        }
      } else {
        textoAcumulado += xml[i];
        i++;
      }
    }
    no.texto = textoAcumulado.trim();
    return no;
  }
  while (i < xml.length && xml[i] !== '<') i++;
  return parseElemento();
}
// um ReadView devolve uma lista de linhas — não sabemos de antemão o nome
// da tag de cada linha (varia por Data Server), então trata qualquer
// filho-do-filho da raiz que tenha filhos próprios (campos) como "1 linha",
// convertendo os campos folha dela em {NOMECAMPO: valorTexto}
function extrairLinhasDeViewXml(xml: string): Record<string, string>[] {
  let raiz: NoXml;
  try { raiz = parsearXmlSimples(xml.trim()); } catch (_e) { return []; }
  return raiz.filhos
    .filter((f) => f.filhos.length > 0)
    .map((linha) => {
      const obj: Record<string, string> = {};
      for (const campo of linha.filhos) if (campo.filhos.length === 0) obj[campo.tag] = campo.texto;
      return obj;
    });
}
// mesma ideia de extrairLinhasDeViewXml, só que pro JSON que o
// RMSRestDataServer devolve: qualquer objeto (ou item de array de objetos),
// no nível que for, vira "1 linha" com seus campos simples (não-objeto)
function extrairLinhasDeJson(no: any): Record<string, string>[] {
  const linhas: Record<string, string>[] = [];
  function visitar(valor: any) {
    if (Array.isArray(valor)) { valor.forEach(visitar); return; }
    if (valor && typeof valor === 'object') {
      const linha: Record<string, string> = {};
      let temCampoSimples = false;
      for (const chave of Object.keys(valor)) {
        const v = valor[chave];
        if (v !== null && typeof v === 'object') visitar(v);
        else { linha[chave] = String(v); temCampoSimples = true; }
      }
      if (temCampoSimples) linhas.push(linha);
    }
  }
  visitar(no);
  return linhas;
}
// o cadastro de Busca no RM é um texto com 1 linha por token, no formato
// "{token} = DataServerName (CAMPO1, CAMPO2, ...) [FILTRO EXTRA]" — o 1º
// campo da lista preenche o {token}, os demais só aparecem no resultado da
// busca (pra ajudar a identificar o registro certo). Tokens diferentes que
// apontam pro MESMO Data Server ficam "ligados": escolher um resultado
// preenche todos de uma vez (ex: código + nome do mesmo produto). O trecho
// opcional em [colchetes] é uma condição SQL fixa (ex: "INATIVO = 0") que
// soma (AND) com a busca por texto — é o equivalente ao campo "Filtro" livre
// que existia na versão antiga, antes da simplificação pra Token/Data
// Server/Campos
// um "campo" da lista pode ser um campo combinado: "NOME=CAMPO_A+CAMPO_B+...".
// Não existe como coluna de verdade — é calculado aqui a partir dos campos
// reais que vieram na linha: se TODOS os valores não-vazios forem numéricos,
// soma; senão, junta como texto (com espaço). Nunca entra no filtro SQL (não
// é uma coluna de verdade pra filtrar), só na exibição/extras do "Imprimir"
function ehCampoCombo(campo: string): { nome: string; partes: string[] } | null {
  const m = /^([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(campo.trim());
  if (!m) return null;
  const partes = m[2].split('+').map((p) => {
    const t = p.trim();
    const i = t.lastIndexOf('.');
    return i === -1 ? t : t.slice(i + 1);
  }).filter(Boolean);
  return partes.length ? { nome: m[1].trim(), partes } : null;
}
// um campo (comum ou combinado) pode vir marcado como "oculto" com o
// prefixo "!" ("!CAMPO" ou "!NOME=A+B+..."): continua sendo buscado e
// combinado normalmente (serve de ingrediente de combo e ainda entra no
// filtro de busca por texto), só não entra em camposExibicao — ou seja,
// não aparece no card da busca nem é capturado como extra pro "Imprimir"
function ehCampoOculto(campo: string): boolean {
  return campo.trim().startsWith('!');
}
function semMarcaOculto(campo: string): string {
  return campo.trim().replace(/^!\s*/, '');
}
// nome que o campo (já sem o "!") usa em camposExibicao: o nome do combo,
// se for um campo combinado, senão o próprio campo sem a qualificação
// "DataServer." (mesma regra que já existia pra exibição/extras)
function nomeExibicaoCampo(campoSemOculto: string): string {
  const combo = ehCampoCombo(campoSemOculto);
  if (combo) return combo.nome;
  const i = campoSemOculto.lastIndexOf('.');
  return i === -1 ? campoSemOculto : campoSemOculto.slice(i + 1);
}
function combinarValorCampo(linha: Record<string, string>, partes: string[]): string {
  const valores = partes.map((p) => linha[p]).filter((v) => v !== undefined && v !== null && v !== '');
  if (!valores.length) return '';
  const numeros = valores.map(Number);
  if (numeros.every((n) => !Number.isNaN(n))) return String(numeros.reduce((a, b) => a + b, 0));
  return valores.join(' ');
}
// acrescenta em cada linha o valor calculado de cada campo combinado —
// usa os campos reais (já extraídos por extrairLinhasDeViewXml/da resposta
// REST, que trazem TODA a linha, não só os configurados) pra calcular
function aplicarCombosNasLinhas(linhas: Record<string, string>[], combos: { nome: string; partes: string[] }[]): Record<string, string>[] {
  if (!combos.length) return linhas;
  return linhas.map((l) => {
    const extra: Record<string, string> = {};
    for (const c of combos) extra[c.nome] = combinarValorCampo(l, c.partes);
    return { ...l, ...extra };
  });
}
function parsearBuscasRm(texto: string): Record<string, { dataServerName: string; campos: string[]; filtroExtra: string }> {
  const mapa: Record<string, { dataServerName: string; campos: string[]; filtroExtra: string }> = {};
  for (const linhaBruta of String(texto || '').split('\n')) {
    const linha = linhaBruta.trim();
    if (!linha) continue;
    const m = /^\{?([A-Za-z0-9_]+)\}?\s*=\s*([A-Za-z0-9_]+)\s*\(([^)]*)\)(?:\s*\[([^\]]*)\])?$/.exec(linha);
    if (!m) continue;
    const campos = m[3].split(',').map((c) => c.trim()).filter(Boolean);
    if (campos.length) mapa[m[1]] = { dataServerName: m[2], campos, filtroExtra: (m[4] || '').trim() };
  }
  return mapa;
}
// busca genérica no RM (ReadView) — usada pela tela de Movimentações pra
// preencher qualquer token configurado a partir de uma busca em vez de
// digitar o código à mão
async function acaoBuscarRmLista(req: any) {
  // usada tanto ao criar (precisa de "inserir") quanto ao editar uma
  // movimentação existente (precisa de "editar") — "visualizar" nunca é
  // usado em nenhuma outra ação desse menu, então nenhum perfil tem isso
  // marcado e a busca sempre recusava mesmo pra quem já pode mexer nela
  const podeBuscar = (await podeAgir(req.contaId, 'movimentos.movimentacoes', 'inserir')) || (await podeAgir(req.contaId, 'movimentos.movimentacoes', 'editar'));
  if (!podeBuscar) return { ok: false, erro: 'Você não tem permissão para buscar dados no RM.' };
  if (!req.tipoMovimentoId) return { ok: false, erro: 'Tipo de movimentação não informado.' };
  if (!req.token) return { ok: false, erro: 'Busca inválida.' };
  const { data: tipo } = await db.from('rm_tipos_movimento').select('*').eq('id', req.tipoMovimentoId).maybeSingle();
  if (!tipo) return { ok: false, erro: 'Tipo de movimentação não encontrado.' };
  const buscas = parsearBuscasRm(tipo.buscas_rm || '');
  const configPrincipal = buscas[req.token];
  if (!configPrincipal) return { ok: false, erro: `O token {${req.token}} ainda não tem busca configurada (Movimentos → Parâmetros).` };
  const dataServerName = configPrincipal.dataServerName;
  // todo token (cabeçalho OU item) que aponte pro mesmo Data Server é
  // preenchido de uma vez só, a partir da mesma linha escolhida
  const linhasMesmoDataServer = Object.entries(buscas).filter(([, cfg]) => cfg.dataServerName === dataServerName);
  // o 1º campo de cada linha é sempre um código/identificador (é ele que
  // preenche o token) — na prática é também o campo mais provável de dar
  // "Ambiguous column name"/"multi-part identifier could not be bound" no
  // filtro, porque é o tipo de coluna repetida entre as tabelas que a view
  // do RM junta (CODFILIAL, CODCFO já confirmaram isso em teste real).
  // Tentar qualificar com o nome do Data Server não resolve (RM não
  // reconhece como alias de tabela), e não dá pra descobrir o alias certo
  // sem acesso ao RM — então o filtro de busca nunca usa o 1º campo de
  // nenhuma linha. Linhas com um único campo (ex: "produtoId = EstPrdDataBR
  // (IDPRD)", só pra preencher mais um token junto na mesma escolha) não
  // contribuem NADA pro filtro — senão o próprio IDPRD/CODIGOREDUZIDO/etc
  // voltaria a dar ambiguidade; só linhas com 2+ campos emprestam os
  // campos a partir do 2º pra busca por texto. Se nenhuma linha do grupo
  // tiver 2+ campos (grupo só com linhas "de preenchimento"), usa todos os
  // campos como último recurso, senão a busca ficaria sem filtro nenhum
  // campo combinado (NOME=A+B+...) nunca é uma coluna de verdade — nunca
  // entra no filtro SQL, só fica disponível pra exibição/extras (calculado
  // depois, já com a linha inteira em mãos). Antes de mais nada, tira o
  // "!" (campo "oculto") de cada campo — o resto do código (filtro, combo)
  // trabalha só com o campo de verdade; o "!" só volta a importar no fim,
  // pra tirar o nome de dentro de camposExibicao
  const gruposNormalizados = linhasMesmoDataServer.map(([, cfg]) => cfg.campos.map((c) => ({ oculto: ehCampoOculto(c), valor: semMarcaOculto(c) })));
  const semCombos = (itens: { oculto: boolean; valor: string }[]) => itens.filter((it) => !ehCampoCombo(it.valor));
  const combosDoGrupo = [...new Map(
    gruposNormalizados.flatMap((itens) => itens.map((it) => ehCampoCombo(it.valor)).filter((c): c is { nome: string; partes: string[] } => !!c))
      .map((c) => [c.nome, c] as const),
  ).values()];
  const camposFiltroPorNome = [...new Set(gruposNormalizados.flatMap((itens) => itens.length > 1 ? semCombos(itens.slice(1)).map((it) => it.valor) : []))];
  const camposExibicaoBrutoItens = gruposNormalizados.flatMap((itens) => semCombos(itens));
  const camposExibicaoBruto = [...new Set(camposExibicaoBrutoItens.map((it) => it.valor))];
  const camposFiltro = camposFiltroPorNome.length ? camposFiltroPorNome : camposExibicaoBruto;
  const camposOcultosNomes = new Set(gruposNormalizados.flatMap((itens) => itens.filter((it) => it.oculto).map((it) => nomeExibicaoCampo(it.valor))));
  const camposExibicao = [...new Set(camposExibicaoBruto.map(nomeExibicaoCampo).concat(combosDoGrupo.map((c) => c.nome)))].filter((nome) => !camposOcultosNomes.has(nome));
  // condição fixa opcional (ex: "INATIVO = 0") — soma com AND em cima da
  // busca por texto; se mais de uma linha do grupo tiver filtro extra
  // diferente, todas entram (AND entre elas também)
  const filtrosExtras = [...new Set(linhasMesmoDataServer.map(([, cfg]) => cfg.filtroExtra).filter(Boolean))];
  if (!tipo.usuario || !tipo.senha_cifrada) return { ok: false, erro: 'Esse tipo de movimentação ainda não tem usuário/senha de escrita cadastrados (Movimentos → Parâmetros).' };
  const { data: cliente } = await db.from('clientes').select('rm_url').eq('id', tipo.cliente_id).maybeSingle();
  if (!cliente || !cliente.rm_url) return { ok: false, erro: 'O cliente desse tipo de movimentação ainda não tem a URL do RM configurada (Cadastros → Clientes).' };
  let senha: string;
  try { senha = await decifrarRmSenha(tipo.senha_cifrada); } catch (_e) {
    return { ok: false, erro: 'Não foi possível decifrar a senha salva desse tipo de movimentação. Cadastre a senha de novo em Movimentos → Parâmetros.' };
  }
  const termo = String(req.termo || '').trim().replace(/'/g, "''");
  const filtroTexto = camposFiltro.map((c) => `${c} LIKE '%${termo}%'`).join(' OR ');
  const filtro = filtrosExtras.length
    ? (filtroTexto ? `(${filtroTexto}) AND ${filtrosExtras.join(' AND ')}` : filtrosExtras.join(' AND '))
    : filtroTexto;
  const base = String(cliente.rm_url || '').trim().replace(/\/+$/, '');
  const url = `${base}/wsDataServer/IwsDataServer`;
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 60000);
  try {
    const { contexto, debug } = await resolverContextoSoap(url, tipo.usuario, senha, tipo.contexto_soap || '', ctl);
    const envelope = `<?xml version="1.0" encoding="utf-8"?>\n<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://www.totvs.com/"><soap:Body><tns:ReadView><tns:DataServerName>${escaparXml(dataServerName)}</tns:DataServerName><tns:Filtro>${escaparXml(filtro)}</tns:Filtro><tns:Contexto>${escaparXml(contexto)}</tns:Contexto></tns:ReadView></soap:Body></soap:Envelope>`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: 'http://www.totvs.com/IwsDataServer/ReadView',
        Authorization: 'Basic ' + btoa(`${tipo.usuario}:${senha}`),
      },
      body: envelope,
      signal: ctl.signal,
    });
    const texto = await resp.text();
    if (!resp.ok) return { ok: false, erro: `O RM respondeu HTTP ${resp.status}. ${(extrairTagSoap(texto, 'faultstring') || texto).slice(0, 500)} ${debug}` };
    // o RM às vezes devolve HTTP 200 com um <soap:Fault> dentro (erro de
    // negócio, não de transporte) — teria passado pelo "!resp.ok" acima
    // sem ser detectado
    const faultstring = extrairTagSoap(texto, 'faultstring');
    if (faultstring) return { ok: false, erro: `O RM recusou a busca: ${faultstring} ${debug}` };
    // ReadViewResult pode vir como tag aberta com conteúdo (linhas),
    // SELF-CLOSED tipo <ReadViewResult/> (zero linhas — resultado
    // legítimo, não é erro), ou simplesmente ausente (aí sim é erro de
    // verdade). extrairTagSoap só pega a 1ª forma — testa a 2ª também
    // antes de desistir
    const resultadoAberto = extrairTagSoap(texto, 'ReadViewResult');
    const resultadoAutoFechado = /<(?:[A-Za-z0-9_]+:)?ReadViewResult\b[^>]*\/>/.test(texto);
    if (resultadoAberto === null && !resultadoAutoFechado) {
      return { ok: false, erro: `O RM não devolveu a tag ReadViewResult esperada. ${debug}\n\nResposta bruta (início): ${texto.slice(0, 800)}` };
    }
    const resultado = resultadoAberto ?? '';
    const todasLinhas = resultado ? extrairLinhasDeViewXml(resultado) : [];
    // o ReadView devolve, junto das linhas de verdade, elementos de
    // metadado da view (grupos/ícones pro combo nativo do RM — campos tipo
    // ID/Image/Hint/Index, sem nada de negócio) — qualquer linha de tabela
    // RM de verdade tem CODCOLIGADA, então usa isso como filtro genérico
    // pra descartar esse lixo sem depender do nome exato da tag
    const linhasDeTabela = todasLinhas.filter((l) => 'CODCOLIGADA' in l);
    // também restringe à coligada do Contexto (ReadView não filtra isso
    // sozinho — sem essa restrição vem fornecedor de TODAS as coligadas)
    const coligadaContexto = /CODCOLIGADA\s*=\s*(-?\d+)/i.exec(contexto || '')?.[1];
    const linhasFiltradas = coligadaContexto ? linhasDeTabela.filter((l) => String(l.CODCOLIGADA) === coligadaContexto) : linhasDeTabela;
    const linhas = aplicarCombosNasLinhas(linhasFiltradas, combosDoGrupo);
    return { ok: true, linhas, camposExibicao, xmlBruto: resultado };
  } catch (e: any) {
    const msg = e?.name === 'AbortError' ? 'O RM não respondeu em 1 minuto (timeout).' : `Não foi possível falar com o RM. ${e?.message || ''}`;
    return { ok: false, erro: msg };
  } finally {
    clearTimeout(timeout);
  }
}
// outra forma de preencher um {token}: em vez de buscar numa tabela via
// ReadView (wsDataServer), roda uma consulta JÁ CADASTRADA em Relatórios
// Gerenciais TOTVS RM (mesmo cliente do tipo de movimentação) — reaproveita
// o mesmo mecanismo que o Dashboard já usa pra executar essas consultas
// (RealizaConsulta via REST, com usuário/senha do CLIENTE, não do tipo de
// movimentação). Formato de cada linha: "{token} = Nome Da Consulta
// (CAMPO1, CAMPO2, ...) [nomeDoParametro]" — "Nome Da Consulta" é o campo
// "nome" cadastrado em Relatórios Gerenciais (pode ter espaço); o [colchete]
// opcional é o nome do parâmetro (dentro do "Parâmetros" dessa consulta) que
// recebe o texto digitado na busca — sem ele, a consulta roda sem filtro
function parsearConsultasSql(texto: string): Record<string, { consultaNome: string; campos: string[]; paramTermo: string }> {
  const mapa: Record<string, { consultaNome: string; campos: string[]; paramTermo: string }> = {};
  for (const linhaBruta of String(texto || '').split('\n')) {
    const linha = linhaBruta.trim();
    if (!linha) continue;
    const m = /^\{?([A-Za-z0-9_]+)\}?\s*=\s*(.+?)\s*\(([^)]*)\)(?:\s*\[([^\]]*)\])?$/.exec(linha);
    if (!m) continue;
    const campos = m[3].split(',').map((c) => c.trim()).filter(Boolean);
    if (campos.length) mapa[m[1]] = { consultaNome: m[2].trim(), campos, paramTermo: (m[4] || '').trim() };
  }
  return mapa;
}
async function acaoBuscarConsultaSqlLista(req: any) {
  const podeBuscar = (await podeAgir(req.contaId, 'movimentos.movimentacoes', 'inserir')) || (await podeAgir(req.contaId, 'movimentos.movimentacoes', 'editar'));
  if (!podeBuscar) return { ok: false, erro: 'Você não tem permissão para buscar dados no RM.' };
  if (!req.tipoMovimentoId) return { ok: false, erro: 'Tipo de movimentação não informado.' };
  if (!req.token) return { ok: false, erro: 'Busca inválida.' };
  const { data: tipo } = await db.from('rm_tipos_movimento').select('*').eq('id', req.tipoMovimentoId).maybeSingle();
  if (!tipo) return { ok: false, erro: 'Tipo de movimentação não encontrado.' };
  const consultas = parsearConsultasSql(tipo.consultas_sql || '');
  const configPrincipal = consultas[req.token];
  if (!configPrincipal) return { ok: false, erro: `O token {${req.token}} ainda não tem consulta SQL configurada (Movimentos → Parâmetros).` };
  const { data: relatorio } = await db.from('rm_relatorios_gerenciais').select('*').eq('nome', configPrincipal.consultaNome).eq('cliente_id', tipo.cliente_id).maybeSingle();
  if (!relatorio) return { ok: false, erro: `Não encontrei a consulta "${configPrincipal.consultaNome}" em Relatórios Gerenciais TOTVS RM pra esse cliente.` };
  const { data: cliente } = await db.from('clientes').select('nome,rm_url,rm_usuario,rm_senha_cifrada').eq('id', tipo.cliente_id).maybeSingle();
  if (!cliente || !cliente.rm_url || !cliente.rm_usuario || !cliente.rm_senha_cifrada) {
    return { ok: false, erro: `O cliente ${cliente?.nome || ''} ainda não tem a conexão com o TOTVS RM configurada (Cadastros → Clientes).` };
  }
  let senha: string;
  try { senha = await decifrarRmSenha(cliente.rm_senha_cifrada); } catch (_e) {
    return { ok: false, erro: 'Não foi possível decifrar a senha salva do RM. Configure a senha de novo em Cadastros → Clientes.' };
  }
  const termo = String(req.termo || '').trim();
  const valoresParametros = configPrincipal.paramTermo ? { [configPrincipal.paramTermo]: termo } : {};
  const parametros = rmSubstituirParametros(relatorio.parametros || '', valoresParametros);
  const url = rmUrlConsulta({ url: cliente.rm_url, sentenca: relatorio.codigo_sentenca, coligada: relatorio.coligada, sistema: relatorio.sistema, parametros });
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 60000);
  try {
    const resp = await fetch(url, {
      headers: { Accept: 'application/json', Authorization: 'Basic ' + btoa(`${cliente.rm_usuario}:${senha}`) },
      signal: ctl.signal,
    });
    const texto = await resp.text();
    if (resp.status === 401 || resp.status === 403) return { ok: false, erro: `O RM recusou o acesso (HTTP ${resp.status}). Confira usuário, senha e a permissão na sentença, em Cadastros → Clientes.` };
    if (!resp.ok) return { ok: false, erro: `O RM respondeu HTTP ${resp.status}. ${texto.slice(0, 500)}`, xmlBruto: texto };
    let js: any;
    try { js = JSON.parse(texto); } catch (_e) { return { ok: false, erro: 'A resposta do RM não veio em JSON. Confira o endereço do serviço REST cadastrado pro cliente.', xmlBruto: texto }; }
    const linhasBrutas = Array.isArray(js) ? js : (js.data || js.items || js.value || []);
    if (!Array.isArray(linhasBrutas)) return { ok: false, erro: `A consulta "${relatorio.nome}" não retornou uma lista de linhas.`, xmlBruto: texto };
    const linhasBase = linhasBrutas.map((l: any) => {
      const obj: Record<string, string> = {};
      for (const chave of Object.keys(l || {})) obj[chave] = String(l[chave]);
      return obj;
    });
    const camposNormalizados = configPrincipal.campos.map((c) => ({ oculto: ehCampoOculto(c), valor: semMarcaOculto(c) }));
    const combos = camposNormalizados.map((it) => ehCampoCombo(it.valor)).filter((c): c is { nome: string; partes: string[] } => !!c);
    const linhas = aplicarCombosNasLinhas(linhasBase, combos);
    const camposOcultosNomes = new Set(camposNormalizados.filter((it) => it.oculto).map((it) => nomeExibicaoCampo(it.valor)));
    const camposExibicao = camposNormalizados.filter((it) => !ehCampoCombo(it.valor)).map((it) => it.valor).concat(combos.map((c) => c.nome))
      .filter((nome) => !camposOcultosNomes.has(nome));
    return { ok: true, linhas, camposExibicao, xmlBruto: texto };
  } catch (e: any) {
    const msg = e?.name === 'AbortError' ? 'O RM não respondeu em 1 minuto (timeout).' : `Não foi possível falar com o RM. ${e?.message || ''}`;
    return { ok: false, erro: msg };
  } finally {
    clearTimeout(timeout);
  }
}
async function acaoEnviarRmMovimentacao(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.movimentacoes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para enviar movimentações pro RM.' };
  if (!req.id) return { ok: false, erro: 'Movimentação não informada.' };
  const { data: mov } = await db.from('rm_movimentacoes').select('*').eq('id', req.id).maybeSingle();
  if (!mov) return { ok: false, erro: 'Movimentação não encontrada.' };
  // trava: uma vez enviada com sucesso pro RM (coligada+IDMOV gravados),
  // não deixa gerar de novo — evita duplicar o movimento no RM
  if (mov.status === 'enviada') {
    return { ok: false, erro: `Essa movimentação já foi enviada pro RM (coligada ${mov.rm_coligada || '?'} / IDMOV ${mov.rm_idmov || '?'}) e não pode ser enviada de novo.`, registro: rmMovimentacaoParaApi(mov) };
  }
  const { data: tipo } = await db.from('rm_tipos_movimento').select('*').eq('id', mov.tipo_movimento_id).maybeSingle();
  if (!tipo) return { ok: false, erro: 'Tipo de movimentação não encontrado.' };
  if (!tipo.usuario || !tipo.senha_cifrada) return { ok: false, erro: 'Esse tipo de movimentação ainda não tem usuário/senha de escrita cadastrados (Movimentos → Parâmetros).' };
  if (!tipo.data_server_name || !tipo.xml_raiz) return { ok: false, erro: 'Esse tipo de movimentação ainda não tem "Nome do Data Server" / "Elemento raiz do XML" cadastrados (Movimentos → Parâmetros).' };
  const { data: cliente } = await db.from('clientes').select('rm_url').eq('id', tipo.cliente_id).maybeSingle();
  if (!cliente || !cliente.rm_url) return { ok: false, erro: 'O cliente desse tipo de movimentação ainda não tem a URL do RM configurada (Cadastros → Clientes).' };
  let template: any;
  try { template = JSON.parse(tipo.json_template || '{}'); } catch (_e) {
    return { ok: false, erro: 'O Json cadastrado nesse tipo de movimentação não é um JSON válido.' };
  }
  let senha: string;
  try { senha = await decifrarRmSenha(tipo.senha_cifrada); } catch (_e) {
    return { ok: false, erro: 'Não foi possível decifrar a senha salva desse tipo de movimentação. Cadastre a senha de novo em Movimentos → Parâmetros.' };
  }
  const itensArrayKeys = String(tipo.itens_array_keys || '').split(',').map((s: string) => s.trim()).filter(Boolean);
  const corpo = montarCorpoMovimentacao(template, mov.valores_header || {}, mov.itens || [], itensArrayKeys);
  const xmlCorpo = corpoParaXml(corpo, tipo.xml_raiz);
  const base = String(cliente.rm_url || '').trim().replace(/\/+$/, '');
  const url = `${base}/wsDataServer/IwsDataServer`;
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 120000);
  const { contexto: contextoFinal, debug: debugAuth } = await resolverContextoSoap(url, tipo.usuario, senha, tipo.contexto_soap || '', ctl);
  // RM grava via SOAP (wsDataServer/IwsDataServer), operação SaveRecord —
  // não é REST/JSON: SaveRecord(DataServerName, XML, Contexto), onde XML é
  // uma STRING contendo o XML de negócio acima (confirmado via o WSDL/XSD
  // do serviço e comparando com um ReadRecord real)
  const envelope = `<?xml version="1.0" encoding="utf-8"?>\n<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="http://www.totvs.com/"><soap:Body><tns:SaveRecord><tns:DataServerName>${escaparXml(tipo.data_server_name)}</tns:DataServerName><tns:XML>${escaparXml(xmlCorpo)}</tns:XML><tns:Contexto>${escaparXml(contextoFinal)}</tns:Contexto></tns:SaveRecord></soap:Body></soap:Envelope>`;
  // devolve também um erro de SALVAR (ex: coluna nova ainda não visível pro
  // PostgREST por falta de "reload schema") separado do erro do RM — sem
  // isso, uma falha aqui ficava muda: a tela mostrava a resposta do RM
  // certinha mas "corpo_enviado" nunca aparecia, sem pista nenhuma do motivo
  async function gravarResultado(status: string, texto: string) {
    const atualizado: any = { status, resposta_rm: texto.slice(0, 4000), corpo_enviado: xmlCorpo };
    if (status === 'enviada') {
      atualizado.enviado_em = new Date().toISOString();
      // SaveRecordResult de sucesso vem como "coligada;idmov" (ex: "3;387366")
      const partes = /^(-?\d+);(-?\d+)$/.exec(texto.trim());
      if (partes) { atualizado.rm_coligada = partes[1]; atualizado.rm_idmov = partes[2]; }
    }
    const { error: erroSalvar } = await db.from('rm_movimentacoes').update(atualizado).eq('id', req.id);
    return { registro: rmMovimentacaoParaApi({ ...mov, ...atualizado }), erroSalvar: erroSalvar ? erroSalvar.message : null };
  }
  function comAvisoDeSalvar(erro: string, erroSalvar: string | null): string {
    return erroSalvar ? `${erro} (aviso: não consegui salvar o resultado no banco: ${erroSalvar})` : erro;
  }
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: 'http://www.totvs.com/IwsDataServer/SaveRecord',
        Authorization: 'Basic ' + btoa(`${tipo.usuario}:${senha}`),
      },
      body: envelope,
      signal: ctl.signal,
    });
    const texto = await resp.text();
    if (resp.status === 401 || resp.status === 403) {
      const { registro, erroSalvar } = await gravarResultado('erro', `${debugAuth}\n\nHTTP ${resp.status}. ${texto}`);
      return { ok: false, erro: comAvisoDeSalvar(`O RM recusou o acesso (HTTP ${resp.status}). Confira usuário/senha desse tipo de movimentação. ${debugAuth}`, erroSalvar), registro };
    }
    if (!resp.ok) {
      const { registro, erroSalvar } = await gravarResultado('erro', `${debugAuth}\n\nHTTP ${resp.status}. ${texto.slice(0, 2000)}`);
      return { ok: false, erro: comAvisoDeSalvar(`O RM respondeu HTTP ${resp.status}. ${(extrairTagSoap(texto, 'faultstring') || texto).slice(0, 500)} ${debugAuth}`, erroSalvar), registro };
    }
    const resultado = extrairTagSoap(texto, 'SaveRecordResult') ?? texto;
    // só é sucesso de verdade quando o RM devolve "coligada;idmov" (ex:
    // "3;387366") — HTTP 200 não garante nada: o RM pode devolver uma
    // exceção de negócio (ex: "Não foi possível encontrar a tabela
    // opcional...") dentro do próprio SaveRecordResult, com status 200.
    // Tratar isso como "enviada" travava a movimentação (trava de reenvio)
    // mesmo ela nunca tendo sido gravada de verdade no RM
    const sucesso = /^(-?\d+);(-?\d+)$/.test(resultado.trim());
    const { registro, erroSalvar } = await gravarResultado(sucesso ? 'enviada' : 'erro', resultado);
    if (!sucesso) return { ok: false, erro: comAvisoDeSalvar(`O RM não confirmou a gravação: ${resultado.slice(0, 800)}`, erroSalvar), registro };
    if (erroSalvar) return { ok: false, erro: comAvisoDeSalvar('O RM aceitou o envio, mas não consegui salvar o resultado no banco.', erroSalvar), registro };
    return { ok: true, registro };
  } catch (e: any) {
    const msg = e?.name === 'AbortError' ? 'O RM não respondeu em 2 minutos (timeout).' : `Não foi possível falar com o RM. ${e?.message || ''}`;
    const { registro, erroSalvar } = await gravarResultado('erro', msg);
    return { ok: false, erro: comAvisoDeSalvar(msg, erroSalvar), registro };
  } finally {
    clearTimeout(timeout);
  }
}
// consulta no RM o status atual do movimento já gravado. Não usa SOAP
// (ReadView/ReadRecord) — ambos davam "Ambiguous column name
// CODCOLIGADA/IDMOV" porque o Data Server do Enviar RM junta header+itens
// numa visão só (necessário pro SaveRecord gravar tudo de uma vez), e essas
// colunas existem em toda tabela do join. Em vez disso usa a API REST do RM
// (RMSRestDataServer), que lê 1 registro pela chave composta direto na URL:
// GET .../RMSRestDataServer/rest/{DataServerName}/{CODCOLIGADA}$_${IDMOV} —
// outro mecanismo dentro do RM, sem esse problema de visão ambígua
async function acaoConsultarStatusRmMovimentacao(req: any) {
  if (!(await podeAgir(req.contaId, 'movimentos.movimentacoes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para consultar status no RM.' };
  if (!req.id) return { ok: false, erro: 'Movimentação não informada.' };
  const { data: mov } = await db.from('rm_movimentacoes').select('*').eq('id', req.id).maybeSingle();
  if (!mov) return { ok: false, erro: 'Movimentação não encontrada.' };
  if (!mov.rm_coligada || !mov.rm_idmov) return { ok: false, erro: 'Essa movimentação ainda não tem Coligada/IDMOV gravados pelo RM — envie pro RM antes de consultar o status.' };
  const { data: tipo } = await db.from('rm_tipos_movimento').select('*').eq('id', mov.tipo_movimento_id).maybeSingle();
  if (!tipo) return { ok: false, erro: 'Tipo de movimentação não encontrado.' };
  if (!tipo.usuario || !tipo.senha_cifrada) return { ok: false, erro: 'Esse tipo de movimentação ainda não tem usuário/senha de escrita cadastrados (Movimentos → Parâmetros).' };
  const dataServerName = tipo.status_data_server_name || tipo.data_server_name;
  if (!dataServerName) return { ok: false, erro: 'Esse tipo de movimentação ainda não tem "Nome do Data Server" cadastrado (Movimentos → Parâmetros).' };
  const { data: cliente } = await db.from('clientes').select('rm_url').eq('id', tipo.cliente_id).maybeSingle();
  if (!cliente || !cliente.rm_url) return { ok: false, erro: 'O cliente desse tipo de movimentação ainda não tem a URL do RM configurada (Cadastros → Clientes).' };
  let senha: string;
  try { senha = await decifrarRmSenha(tipo.senha_cifrada); } catch (_e) {
    return { ok: false, erro: 'Não foi possível decifrar a senha salva desse tipo de movimentação. Cadastre a senha de novo em Movimentos → Parâmetros.' };
  }
  // chave composta no formato que o endpoint REST espera: {COLIGADA}$_${IDMOV}
  const chave = `${mov.rm_coligada}$_$${mov.rm_idmov}`;
  const base = String(cliente.rm_url || '').trim().replace(/\/+$/, '');
  const url = `${base}/RMSRestDataServer/rest/${encodeURIComponent(dataServerName)}/${encodeURIComponent(chave)}`;
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 60000);
  try {
    // a chave na URL não basta — sem um jeito de informar a coligada
    // separadamente, o RM resolve pra "-1" (confirmado em teste real: erro
    // "Na coligada -1 não existe tipo de movimento..." mesmo com a coligada
    // certa dentro da chave). Manda também como header "coligada", convenção
    // comum da API REST do RM pra resolver esse contexto
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: 'Basic ' + btoa(`${tipo.usuario}:${senha}`),
        coligada: String(mov.rm_coligada),
      },
      signal: ctl.signal,
    });
    const texto = await resp.text();
    if (resp.status === 404) return { ok: false, erro: `O RM não encontrou nenhum movimento com Coligada ${mov.rm_coligada} / IDMOV ${mov.rm_idmov} nesse Data Server.`, xmlBruto: texto };
    if (!resp.ok) return { ok: false, erro: `O RM respondeu HTTP ${resp.status}. ${texto.slice(0, 800)}`, xmlBruto: texto };
    let linhas: Record<string, string>[] = [];
    try { linhas = extrairLinhasDeJson(JSON.parse(texto)); } catch (_e) { linhas = extrairLinhasDeViewXml(texto); }
    if (!linhas.length) return { ok: false, erro: `O RM devolveu uma resposta vazia pra Coligada ${mov.rm_coligada} / IDMOV ${mov.rm_idmov}.`, xmlBruto: texto };
    return { ok: true, linhas, xmlBruto: texto };
  } catch (e: any) {
    const msg = e?.name === 'AbortError' ? 'O RM não respondeu em 1 minuto (timeout).' : `Não foi possível falar com o RM. ${e?.message || ''}`;
    return { ok: false, erro: msg };
  } finally {
    clearTimeout(timeout);
  }
}

// monta a URL de consulta igual o painel standalone fazia (RealizaConsulta
// da API de Consultas SQL do RM), mas a chamada em si agora é feita AQUI
// no backend — usuário/senha do RM nunca mais trafegam pro navegador
// troca {nomeDoParametro} pelo valor informado na hora de "Atualizar do RM"
// (o front detecta os nomes e manda um valor pra cada); nome sem valor
// informado vira string vazia, nunca vai literal "{...}" pro RM
function rmSubstituirParametros(parametros: string, valores: any): string {
  if (!parametros) return parametros;
  const mapa = valores && typeof valores === 'object' ? valores : {};
  return parametros.replace(/\{([^{}]+)\}/g, (_m, nome) => {
    const v = mapa[String(nome).trim()];
    return v === undefined || v === null ? '' : String(v);
  });
}
function rmUrlConsulta(c: { url: string; sentenca: string; coligada: string; sistema: string; parametros?: string }): string {
  const base = String(c.url || '').trim().replace(/\/+$/, '');
  let u = `${base}/api/framework/v1/consultaSQLServer/RealizaConsulta/${encodeURIComponent(c.sentenca)}/${encodeURIComponent(c.coligada)}/${encodeURIComponent(c.sistema)}`;
  if (c.parametros && c.parametros.trim()) u += '?parameters=' + encodeURIComponent(c.parametros.trim());
  return u;
}
async function acaoExecutarRmRelatorioGerencial(req: any) {
  // painel especial (Painel de Recebíveis) continua checando a permissão de
  // sempre; um painel genérico é liberado pela allowlist (perfil/conta),
  // igual a lista já filtra na tela — NÃO pela permissão genérica de menu,
  // que é só quem pode editar/cadastrar, não quem pode ver
  const { data: painel } = req.painelId ? await db.from('rm_paineis').select('tipo').eq('id', req.painelId).maybeSingle() : { data: null };
  if (!painel || painel.tipo === 'especial') {
    if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.painelrecebiveis', 'visualizar'))) return { ok: false, erro: 'Você não tem permissão para ver esse relatório.' };
  } else if (!(await painelAcessivel(req.contaId, req.painelId))) {
    return { ok: false, erro: 'Você não tem permissão para ver esse painel.' };
  }
  if (!req.clienteId) return { ok: false, erro: 'Escolha um cliente.' };
  // um USUARIO só pode ver o painel do PRÓPRIO cliente — a tela já esconde
  // os outros no seletor, mas confere de novo aqui pra não dar pra pedir
  // o clienteId de outra empresa direto na API
  const { data: contaChamando } = await db.from('contas').select('perfil,cliente_id').eq('id', req.contaId).maybeSingle();
  if (contaChamando?.perfil === 'USUARIO' && String(contaChamando.cliente_id || '') !== String(req.clienteId)) {
    return { ok: false, erro: 'Você só pode ver o painel do seu próprio cliente.' };
  }
  const [{ data: cliente }, { data: relatorio }] = await Promise.all([
    db.from('clientes').select('nome,rm_url,rm_usuario,rm_senha_cifrada').eq('id', req.clienteId).maybeSingle(),
    req.relatorioId
      ? db.from('rm_relatorios_gerenciais').select('*').eq('id', req.relatorioId).maybeSingle()
      // cada cliente tem sua própria linha (mesmo slug, cliente_id
      // diferente) — por isso a busca sempre filtra pelos dois
      : db.from('rm_relatorios_gerenciais').select('*').eq('slug', req.slug || '').eq('cliente_id', req.clienteId).maybeSingle(),
  ]);
  if (!cliente) return { ok: false, erro: 'Cliente não encontrado.' };
  if (!relatorio) return { ok: false, erro: 'Esse cliente ainda não tem um relatório cadastrado em Relatórios Gerenciais TOTVS RM → Cadastro de Relatórios.' };
  if (!cliente.rm_url || !cliente.rm_usuario || !cliente.rm_senha_cifrada) {
    return { ok: false, erro: `O cliente ${cliente.nome} ainda não tem a conexão com o TOTVS RM configurada (Cadastros → Clientes).` };
  }
  let senha: string;
  try {
    senha = await decifrarRmSenha(cliente.rm_senha_cifrada);
  } catch (_e) {
    return { ok: false, erro: 'Não foi possível decifrar a senha salva do RM. Configure a senha de novo em Cadastros → Clientes.' };
  }
  const parametros = rmSubstituirParametros(relatorio.parametros || '', req.valoresParametros);
  const url = rmUrlConsulta({ url: cliente.rm_url, sentenca: relatorio.codigo_sentenca, coligada: relatorio.coligada, sistema: relatorio.sistema, parametros });
  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 120000);
  try {
    const resp = await fetch(url, {
      headers: { Accept: 'application/json', Authorization: 'Basic ' + btoa(`${cliente.rm_usuario}:${senha}`) },
      signal: ctl.signal,
    });
    const texto = await resp.text();
    if (resp.status === 401 || resp.status === 403) return { ok: false, erro: `O RM recusou o acesso (HTTP ${resp.status}). Confira usuário, senha e a permissão do usuário na sentença, em Cadastros → Clientes.` };
    if (!resp.ok) return { ok: false, erro: `O RM respondeu HTTP ${resp.status}. ${texto.slice(0, 300)}` };
    let js: any;
    try { js = JSON.parse(texto); } catch (_e) { return { ok: false, erro: 'A resposta do RM não veio em JSON. Confira o endereço do serviço REST cadastrado pro cliente.' }; }
    const linhas = Array.isArray(js) ? js : (js.data || js.items || js.value || []);
    if (!Array.isArray(linhas)) return { ok: false, erro: `A consulta ${relatorio.codigo_sentenca} não retornou uma lista de linhas.` };
    return { ok: true, linhas, nomeRelatorio: relatorio.nome };
  } catch (e: any) {
    if (e?.name === 'AbortError') return { ok: false, erro: 'O RM demorou mais de 2 minutos para responder.' };
    return { ok: false, erro: 'Não foi possível falar com o RM. Confira o endereço do serviço REST e se o servidor está acessível. ' + (e?.message || '') };
  } finally {
    clearTimeout(timeout);
  }
}
// grava a grade de widgets configurável de um painel (ex: 'painel-recebiveis')
// — compartilhada por todo mundo que usa aquele painel, não por cliente.
// A permissão que vale depende do TIPO do painel: o especial (Painel de
// Recebíveis, tela fixa no código) continua checando a permissão de sempre;
// um painel genérico novo checa a permissão nova de Painéis.
async function acaoSalvarRmPainelLayout(req: any) {
  if (!req.slug) return { ok: false, erro: 'Painel não informado.' };
  const { data: painel } = await db.from('rm_paineis').select('tipo').eq('slug', req.slug).maybeSingle();
  const menu = painel?.tipo === 'especial' ? 'relatoriosgerenciaisrm.painelrecebiveis' : 'relatoriosgerenciaisrm.paineis';
  if (!(await podeAgir(req.contaId, menu, 'editar'))) return { ok: false, erro: 'Você não tem permissão para configurar esse painel.' };
  if (!Array.isArray(req.widgets)) return { ok: false, erro: 'Lista de widgets inválida.' };
  const filtros = Array.isArray(req.filtros) ? req.filtros : [];
  const medidas = Array.isArray(req.medidas) ? req.medidas : [];
  const { error } = await db.from('rm_painel_layouts').upsert({ slug: req.slug, widgets: req.widgets, filtros, medidas, atualizado_em: new Date().toISOString() });
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
// cadastro de Painéis — cada painel vincula 1+ Consultas SQL já
// cadastradas (rm_relatorios_gerenciais). "slug" é gerado a partir do nome
// na criação e nunca muda depois (é por ele que a grade de widgets do
// painel — rm_painel_layouts — e a tela que abre o painel acham ele).
function gerarSlugPainel(nome: string): string {
  const base = String(nome || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'painel';
  return base + '-' + crypto.randomUUID().slice(0, 6);
}
async function acaoAddRmPainel(req: any) {
  if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.paineis', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar painéis.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Informe o nome do painel.' };
  const consultas = Array.isArray(req.consultas) ? req.consultas.map(String) : [];
  const registro = { id: gerarId(), slug: gerarSlugPainel(req.nome), nome: req.nome, tipo: 'generico', consultas, setor_id: req.setorId || null };
  const { error } = await db.from('rm_paineis').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: rmPainelParaApi(registro) };
}
async function acaoAtualizarRmPainel(req: any) {
  if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.paineis', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar painéis.' };
  if (!req.id) return { ok: false, erro: 'Painel não informado.' };
  const atualizado: any = {};
  if (req.nome !== undefined && String(req.nome).trim()) atualizado.nome = req.nome;
  if (req.consultas !== undefined) atualizado.consultas = Array.isArray(req.consultas) ? req.consultas.map(String) : [];
  if (req.setorId !== undefined) atualizado.setor_id = req.setorId || null;
  const { error } = await db.from('rm_paineis').update(atualizado).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRemoverRmPainel(req: any) {
  if (!(await podeAgir(req.contaId, 'relatoriosgerenciaisrm.paineis', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover painéis.' };
  const { data: painel } = await db.from('rm_paineis').select('tipo').eq('id', req.id).maybeSingle();
  if (painel?.tipo === 'especial') return { ok: false, erro: 'O Painel de Recebíveis não pode ser removido — ele é fixo no sistema.' };
  await db.from('rm_paineis').delete().eq('id', req.id);
  return { ok: true };
}
// Setores — cadastrados dentro do form do Cliente (Cadastros → Clientes),
// usados só pra agrupar Painéis em guias (ver setorParaApi/rm_paineis.setor_id)
async function acaoAddSetor(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.clientes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar clientes.' };
  if (!req.clienteId) return { ok: false, erro: 'Cliente não informado.' };
  if (!req.nome || !String(req.nome).trim()) return { ok: false, erro: 'Informe o nome do setor.' };
  const registro = { id: gerarId(), nome: req.nome.trim(), cliente_id: req.clienteId };
  const { error } = await db.from('setores').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, registro: setorParaApi(registro) };
}
async function acaoRemoverSetor(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.clientes', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar clientes.' };
  if (!req.id) return { ok: false, erro: 'Setor não informado.' };
  await db.from('rm_paineis').update({ setor_id: null }).eq('setor_id', req.id);
  await db.from('setores').delete().eq('id', req.id);
  return { ok: true };
}

async function acaoRemoverTipo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tipos', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover tipos.' };
  await db.from('tipos').delete().eq('id', req.id);
  await db.from('valores').delete().eq('tipo_id', req.id);
  return { ok: true };
}

// recebe a lista completa de ids de status na nova ordem desejada e regrava
// o campo "ordem" de cada um (0,1,2...) — usada pelos botões ▲▼ em
// Cadastros → Status, e reflete direto na ordem das colunas do Kanban
async function acaoReordenarStatus(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.status', 'editar'))) return { ok: false, erro: 'Você não tem permissão para reordenar status.' };
  const ids: string[] = Array.isArray(req.ids) ? req.ids : [];
  for (let i = 0; i < ids.length; i++) {
    await db.from('status_list').update({ ordem: i }).eq('id', ids[i]);
  }
  return { ok: true };
}

/* ---------- valores/hora ---------- */
async function acaoSalvarValor(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.valores', 'editar')) && !(await podeAgir(req.contaId, 'cadastros.valores', 'inserir'))) {
    return { ok: false, erro: 'Você não tem permissão para gerenciar valores.' };
  }
  // sem .maybeSingle(): se por acaso já existir mais de uma linha duplicada
  // pra essa combinação (era o que causava valor zerado ao salvar
  // atendimento), isso não quebra — junta tudo numa lista e limpa o excesso.
  const { data: existentes, error: erroSelect } = await db.from('valores').select('id,empresa_id')
    .eq('atendente_id', req.atendenteId).eq('cliente_id', req.clienteId).eq('tipo_id', req.tipoId);
  if (erroSelect) return { ok: false, erro: erroSelect.message };

  const id = (existentes && existentes[0]) ? existentes[0].id : gerarId();
  const empresaId = req.empresaId || (existentes && existentes[0] ? existentes[0].empresa_id : null);
  const { error } = await db.from('valores').upsert(
    { id, atendente_id: req.atendenteId, cliente_id: req.clienteId, tipo_id: req.tipoId, real: req.real, ananda: req.ananda, valor_segundo_atend: req.valorSegundoAtend || 0, empresa_id: empresaId },
    { onConflict: 'atendente_id,cliente_id,tipo_id' }
  );
  if (error) return { ok: false, erro: error.message };

  // limpeza automática: apaga duplicatas antigas dessa mesma combinação, se sobrou alguma
  if (existentes && existentes.length > 1) {
    const idsExtras = existentes.slice(1).map((e: any) => e.id);
    await db.from('valores').delete().in('id', idsExtras);
  }

  return { ok: true };
}

// Recalcula vhr/vha/totalReal/totalAnanda com base na tabela de valores
// atual — só quando encontra uma combinação atendente+cliente+tipo com
// valor cadastrado. Se não encontrar (nome não bate, tabela auxiliar veio
// vazia por qualquer motivo, etc.), PULA aquele atendimento sem tocar nele
// — nunca zera um valor que já existia. É intencionalmente "tudo ou nada"
// nas consultas: se qualquer uma falhar, aborta sem escrever nada, em vez
// de seguir em frente como se as tabelas estivessem vazias (foi isso que
// causou os valores zerados numa versão anterior desta função).
async function acaoRecalcularValores(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.valores', 'editar'))) return { ok: false, erro: 'Você não tem permissão para recalcular valores.' };

  const empresaId = req.empresaId || null;
  let qAtendimentos = db.from('atendimentos').select('*');
  let qValores = db.from('valores').select('*');
  let qClientes = db.from('clientes').select('*');
  if (empresaId) { qAtendimentos = qAtendimentos.eq('empresa_id', empresaId); qValores = qValores.eq('empresa_id', empresaId); qClientes = qClientes.eq('empresa_id', empresaId); }
  const [rAtendimentos, rValores, rClientes, rTipos, rContas] = await Promise.all([
    qAtendimentos,
    qValores,
    qClientes,
    db.from('tipos').select('*'),
    db.from('contas').select('*').eq('perfil', 'ATENDENTE'),
  ]);

  // se qualquer uma das 5 consultas falhar, para tudo — não escreve nada
  for (const r of [rAtendimentos, rValores, rClientes, rTipos, rContas]) {
    if (r.error) return { ok: false, erro: 'Erro ao ler dados, nada foi alterado: ' + r.error.message };
  }

  const clientes = rClientes.data || [];
  const tipos = rTipos.data || [];
  const contasAtendentes = rContas.data || [];
  const valores = rValores.data || [];
  const lista = rAtendimentos.data || [];

  // proteção extra: se a tabela de valores voltou vazia, tem algo muito
  // errado (você confirmou que ela tem dados) — melhor abortar do que
  // recalcular tudo pra zero
  if (valores.length === 0) return { ok: false, erro: 'A tabela de valores voltou vazia — abortado por segurança. Confira Cadastros → Valores antes de tentar de novo.' };

  let atualizados = 0;
  let semCorrespondencia = 0;
  for (const a of lista) {
    const cliente = clientes.find((c: any) => c.nome === a.cliente);
    const tipo = tipos.find((t: any) => t.nome === a.tipo);
    const contaAtendente = a.atendente ? contasAtendentes.find((c: any) => c.nome === a.atendente) : null;

    if (!cliente || !tipo || !contaAtendente) { semCorrespondencia++; continue; }
    const valor = valores.find((v: any) => v.atendente_id === contaAtendente.id && v.cliente_id === cliente.id && v.tipo_id === tipo.id);
    if (!valor) { semCorrespondencia++; continue; } // não encontrado — pula, não zera

    const real = Number(valor.real);
    const ananda = Number(valor.ananda);
    const qtd = Number(a.qtd) || 0;
    const novoTotalReal = qtd * real;
    const novoTotalAnanda = qtd * ananda;

    // segundo atendente (se tiver) — usa a taxa "Valor 2º Atendente/h" da
    // mesma linha de valores encontrada acima, igual acontece ao salvar
    const temAtendente2 = a.atendente2 && contasAtendentes.some((c: any) => c.nome === a.atendente2);
    const ananda2 = temAtendente2 ? Number(valor.valor_segundo_atend || 0) : 0;
    const horasAtendente2 = temAtendente2 ? (Number(a.horas_atendente2) || 0) : 0;
    const novoTotalAnanda2 = horasAtendente2 * ananda2;

    const mudou = Number(a.vhr) !== real || Number(a.vha) !== ananda ||
      Number(a.total_real) !== novoTotalReal || Number(a.total_ananda) !== novoTotalAnanda ||
      Number(a.vha2 || 0) !== ananda2 || Number(a.total_ananda2 || 0) !== novoTotalAnanda2;

    if (mudou) {
      const { error } = await db.from('atendimentos').update({
        vhr: real, vha: ananda, total_real: novoTotalReal, total_ananda: novoTotalAnanda,
        vha2: ananda2, total_ananda2: novoTotalAnanda2,
      }).eq('id', a.id);
      if (!error) atualizados++;
    }
  }

  return { ok: true, total: lista.length, atualizados, semCorrespondencia };
}

/* =========================================================
   Gerador SQL RM — dicionário de dados do TOTVS RM (tabelas, campos e
   relacionamentos) guardado no nosso banco, pra montar consultas SQL
   Server sem decorar nome de tabela/campo do RM. Alimentado por
   importação em lote (GDIC2 = dicionário, GLINKSREL = relacionamentos)
   ou cadastro manual — ver Cadastros → Tabelas RM/Campos RM/
   Relacionamentos RM/Tabelas Auxiliares RM e Utilitários → Gerador SQL RM.
   ========================================================= */
function normalizarNomeRm(s: any): string {
  return String(s || '').trim().toUpperCase();
}
// chave composta do RM vem como "CODCOLIGADA,CHAPA" (às vezes com espaço
// depois da vírgula) — normaliza pra sempre "CODCOLIGADA,CHAPA", sem espaço,
// pra bater exatamente na hora de comparar/gerar o SQL
function normalizarCamposRm(s: any): string {
  return String(s || '').split(',').map((x) => x.trim().toUpperCase()).filter(Boolean).join(',');
}
// tira caracteres que quebrariam a sintaxe de filtro do PostgREST (usada
// direto numa string interpolada em .or()/.in()) — a busca continua
// funcionando normalmente, só perde esses símbolos específicos
function sanitizarBuscaRm(s: any): string {
  return String(s || '').replace(/[,()%*]/g, ' ').trim();
}
function dedupPorChaveRm<T>(arr: T[], chave: (x: T) => string): T[] {
  const mapa = new Map<string, T>();
  for (const item of arr) mapa.set(chave(item), item);
  return [...mapa.values()];
}
// verdadeiro se a conta tiver a permissão pedida em QUALQUER um dos menus
// informados — usado pelas telas que servem tanto o Cadastro (admin) quanto
// o Gerador SQL RM (uso corrente, ex: buscar tabelas/campos pra montar consulta)
async function podeAgirRm(contaId: string, menus: string[], campo: 'visualizar' | 'editar' | 'excluir' | 'inserir'): Promise<boolean> {
  for (const m of menus) { if (await podeAgir(contaId, m, campo)) return true; }
  return false;
}
function rmTabelaParaApi(t: any) {
  return { id: t.id, nome: t.nome, apelido: t.apelido || '', descricao: t.descricao || '', auxiliar: !!t.auxiliar, auxCampoCodigo: t.aux_campo_codigo || '', auxCampoDescricao: t.aux_campo_descricao || '' };
}
function rmCampoParaApi(c: any) {
  return { id: c.id, tabelaId: c.tabela_id, nome: c.nome, rotulo: c.rotulo || '', tipo: c.tipo || '' };
}
function rmConsultaParaApi(c: any) {
  return { id: c.id, nome: c.nome, tabelaPrincipalId: c.tabela_principal_id, config: c.config, sqlGerado: c.sql_gerado, criadoPor: c.criado_por || '', criadoEm: c.criado_em };
}

// busca tabelas por nome em pedaços pequenos — um único .in('nome', [...])
// com centenas/milhares de nomes de uma vez (comum na importação do
// GLINKSREL, onde cada linha cita 2 tabelas e um lote de 1500 linhas pode
// citar milhares de nomes distintos) monta uma URL gigante e o servidor
// recusa a requisição (erro de protocolo HTTP/2)
async function buscarTabelasExistentesRm(nomes: any[]): Promise<{ mapa: Map<string, string>; erro?: string }> {
  const mapa = new Map<string, string>();
  const TAM_PEDACO = 150;
  for (let i = 0; i < nomes.length; i += TAM_PEDACO) {
    const pedaco = nomes.slice(i, i + TAM_PEDACO);
    const { data, error } = await db.from('rm_tabelas').select('id,nome').in('nome', pedaco);
    if (error) return { mapa, erro: error.message };
    (data || []).forEach((t: any) => mapa.set(t.nome, t.id));
  }
  return { mapa };
}

// miolo sem checagem de permissão — usado pela versão autenticada
// (acaoRmListarTabelas) e pela pública (acaoRmPublicoListarTabelas)
async function nucleoRmListarTabelas(req: any) {
  const limite = Math.min(Number(req.limit) || 40, 1000);
  const offset = Math.max(Number(req.offset) || 0, 0);
  let query = db.from('rm_tabelas').select('*', { count: 'exact' }).order('nome').range(offset, offset + limite - 1);
  if (req.somenteAuxiliares) query = query.eq('auxiliar', true);
  if (req.busca) {
    const termo = sanitizarBuscaRm(req.busca);
    query = query.or(`nome.ilike.%${termo}%,apelido.ilike.%${termo}%`);
  }
  const { data, error, count } = await query;
  if (error) return { ok: false, erro: error.message };
  return { ok: true, tabelas: (data || []).map(rmTabelaParaApi), total: count || 0 };
}
async function acaoRmListarTabelas(req: any) {
  if (!(await podeAgirRm(req.contaId, ['utilitarios.sqlrm', 'cadastros.tabelasrm'], 'visualizar'))) {
    return { ok: false, erro: 'Você não tem permissão para ver as tabelas do RM.' };
  }
  return nucleoRmListarTabelas(req);
}
async function acaoRmAddTabela(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tabelasrm', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar tabelas do RM.' };
  const nome = normalizarNomeRm(req.nome);
  if (!nome) return { ok: false, erro: 'Informe o nome real da tabela.' };
  const { data: existente } = await db.from('rm_tabelas').select('id').eq('nome', nome).maybeSingle();
  if (existente) return { ok: false, erro: 'Já existe uma tabela cadastrada com esse nome.' };
  const registro = { id: gerarId(), nome, apelido: req.apelido || nome, descricao: req.descricao || '' };
  const { error } = await db.from('rm_tabelas').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, tabela: rmTabelaParaApi(registro) };
}
async function acaoRmAtualizarTabela(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tabelasrm', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar tabelas do RM.' };
  const atualizacao: any = {};
  if (req.apelido !== undefined) atualizacao.apelido = req.apelido;
  if (req.descricao !== undefined) atualizacao.descricao = req.descricao;
  const { error } = await db.from('rm_tabelas').update(atualizacao).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRmRemoverTabela(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tabelasrm', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover tabelas do RM.' };
  await db.from('rm_tabelas').delete().eq('id', req.id);
  return { ok: true };
}

// importação em lote do dicionário do RM (export GDIC2: TABELA;COLUNA;
// DESCRICAO;...) — o front-end já manda só as 3 colunas que interessam,
// em lotes de ~1500 linhas, pra nunca estourar tempo/tamanho de uma
// requisição só, mesmo num dicionário com mais de 100 mil linhas.
// COLUNA "#" é uma linha especial do RM: não é um campo de verdade, é o
// próprio rótulo/descrição da tabela.
async function acaoRmImportarDicionarioLote(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tabelasrm', 'inserir'))) {
    return { ok: false, erro: 'Você não tem permissão para importar o dicionário do RM.' };
  }
  const linhas = (Array.isArray(req.linhas) ? req.linhas : [])
    .map((l: any) => ({ tabela: normalizarNomeRm(l.tabela), coluna: String(l.coluna || '').trim(), descricao: String(l.descricao || '').trim() }))
    .filter((l: any) => l.tabela);
  if (linhas.length === 0) return { ok: true, tabelas: 0, campos: 0 };

  const nomesTabelas = [...new Set(linhas.map((l: any) => l.tabela))] as string[];
  // 1) descobre quem já existe (pelo nome) — só depois disso decide o que
  // é INSERT (nome ainda não existe, precisa de id novo) e o que é UPDATE
  // (nome já existe, usa o id de verdade — nunca gera/upserta sem saber o
  // id certo, que foi exatamente a causa do erro "null value in column id")
  const { mapa: mapaId, erro: erroExistentes } = await buscarTabelasExistentesRm(nomesTabelas);
  if (erroExistentes) return { ok: false, erro: erroExistentes };

  const nomesFaltando = nomesTabelas.filter((nome) => !mapaId.has(nome));
  if (nomesFaltando.length) {
    const novos = nomesFaltando.map((nome) => ({ id: gerarId(), nome }));
    const { data: inseridos, error: erroInsert } = await db.from('rm_tabelas').insert(novos).select('id,nome');
    if (erroInsert) return { ok: false, erro: erroInsert.message };
    (inseridos || []).forEach((t: any) => mapaId.set(t.nome, t.id));
  }

  // 2) aplica o rótulo/descrição da tabela (linhas coluna="#") via upsert
  // por id — o id usado é sempre o real (recém-criado ou já existente),
  // então "on conflict (id) do update" nunca troca o id de ninguém
  const linhasTabela = dedupPorChaveRm(linhas.filter((l: any) => l.coluna === '#' && l.descricao), (l: any) => l.tabela);
  if (linhasTabela.length) {
    const atualizacoesTabela = linhasTabela
      .map((l: any) => {
        const id = mapaId.get(l.tabela);
        return id ? { id, nome: l.tabela, apelido: l.descricao, descricao: l.descricao } : null;
      })
      .filter(Boolean);
    if (atualizacoesTabela.length) {
      const { error: erroApelido } = await db.from('rm_tabelas').upsert(atualizacoesTabela, { onConflict: 'id' });
      if (erroApelido) return { ok: false, erro: erroApelido.message };
    }
  }

  const linhasCampo = dedupPorChaveRm(
    linhas.filter((l: any) => l.coluna && l.coluna !== '#'),
    (l: any) => `${l.tabela}|${normalizarNomeRm(l.coluna)}`
  );
  let camposProcessados = 0;
  if (linhasCampo.length) {
    const registrosCampo = linhasCampo
      .map((l: any) => {
        const tabelaId = mapaId.get(l.tabela);
        if (!tabelaId) return null;
        return { id: gerarId(), tabela_id: tabelaId, nome: normalizarNomeRm(l.coluna), rotulo: l.descricao };
      })
      .filter(Boolean);
    if (registrosCampo.length) {
      const { error: erroCampo } = await db.from('rm_campos').upsert(registrosCampo, { onConflict: 'tabela_id,nome', ignoreDuplicates: false });
      if (erroCampo) return { ok: false, erro: erroCampo.message };
      camposProcessados = registrosCampo.length;
    }
  }
  return { ok: true, tabelas: nomesTabelas.length, campos: camposProcessados };
}

async function nucleoRmListarCampos(req: any) {
  if (!req.tabelaId) return { ok: true, campos: [] };
  let query = db.from('rm_campos').select('*').eq('tabela_id', req.tabelaId).order('nome');
  if (req.busca) {
    const termo = sanitizarBuscaRm(req.busca);
    query = query.or(`nome.ilike.%${termo}%,rotulo.ilike.%${termo}%`);
  }
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  return { ok: true, campos: (data || []).map(rmCampoParaApi) };
}
async function acaoRmListarCampos(req: any) {
  if (!(await podeAgirRm(req.contaId, ['utilitarios.sqlrm', 'cadastros.camposrm'], 'visualizar'))) {
    return { ok: false, erro: 'Você não tem permissão para ver os campos do RM.' };
  }
  return nucleoRmListarCampos(req);
}
async function acaoRmAddCampo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.camposrm', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar campos do RM.' };
  const nome = normalizarNomeRm(req.nome);
  if (!nome || !req.tabelaId) return { ok: false, erro: 'Informe a tabela e o nome real do campo.' };
  const registro = { id: gerarId(), tabela_id: req.tabelaId, nome, rotulo: req.rotulo || nome, tipo: req.tipo || '' };
  const { error } = await db.from('rm_campos').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, campo: rmCampoParaApi(registro) };
}
async function acaoRmAtualizarCampo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.camposrm', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar campos do RM.' };
  const atualizacao: any = {};
  if (req.rotulo !== undefined) atualizacao.rotulo = req.rotulo;
  if (req.tipo !== undefined) atualizacao.tipo = req.tipo;
  const { error } = await db.from('rm_campos').update(atualizacao).eq('id', req.id);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
async function acaoRmRemoverCampo(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.camposrm', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover campos do RM.' };
  await db.from('rm_campos').delete().eq('id', req.id);
  return { ok: true };
}

// devolve os relacionamentos de UMA tabela (dos dois lados — ela pode ser
// origem ou destino do relacionamento no RM) já com o nome/apelido da
// OUTRA tabela resolvido — é isso que faz a lista de "tabelas relacionadas"
// do Gerador SQL RM mostrar só quem realmente tem relação com a principal
async function nucleoRmListarRelacionamentosDe(req: any) {
  const tabelaId = String(req.tabelaId || '');
  if (!/^[a-zA-Z0-9-]+$/.test(tabelaId)) return { ok: true, relacionamentos: [] };
  const { data, error } = await db.from('rm_relacionamentos').select('*')
    .or(`tabela_origem_id.eq.${tabelaId},tabela_destino_id.eq.${tabelaId}`);
  if (error) return { ok: false, erro: error.message };
  const idsTabelas = new Set<string>();
  (data || []).forEach((r: any) => { idsTabelas.add(r.tabela_origem_id); idsTabelas.add(r.tabela_destino_id); });
  const { data: tabelas } = idsTabelas.size ? await db.from('rm_tabelas').select('id,nome,apelido').in('id', [...idsTabelas]) : { data: [] as any[] };
  const mapaTabela = new Map<string, any>((tabelas || []).map((t: any) => [t.id, t]));
  const relacionamentos = (data || []).map((r: any) => {
    const outraId = r.tabela_origem_id === tabelaId ? r.tabela_destino_id : r.tabela_origem_id;
    const outra = mapaTabela.get(outraId);
    const meuCampo = r.tabela_origem_id === tabelaId ? r.campo_origem : r.campo_destino;
    const campoOutra = r.tabela_origem_id === tabelaId ? r.campo_destino : r.campo_origem;
    return {
      id: r.id, tipoJoin: r.tipo_join,
      outraTabelaId: outraId, outraTabelaNome: outra ? outra.nome : '', outraTabelaApelido: outra ? (outra.apelido || outra.nome) : '',
      meuCampo, campoOutraTabela: campoOutra,
    };
  });
  return { ok: true, relacionamentos };
}
async function acaoRmListarRelacionamentosDe(req: any) {
  if (!(await podeAgirRm(req.contaId, ['utilitarios.sqlrm', 'cadastros.relacionamentosrm'], 'visualizar'))) {
    return { ok: false, erro: 'Você não tem permissão para ver os relacionamentos do RM.' };
  }
  return nucleoRmListarRelacionamentosDe(req);
}
// lista/busca administrativa (tela Cadastros → Relacionamentos RM) — filtra
// pelo nome/apelido de qualquer uma das tabelas envolvidas
async function acaoRmListarRelacionamentos(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.relacionamentosrm', 'visualizar'))) {
    return { ok: false, erro: 'Você não tem permissão para ver os relacionamentos do RM.' };
  }
  const limite = Math.min(Number(req.limit) || 50, 1000);
  let idsTabelasFiltro: string[] | null = null;
  if (req.busca) {
    const termo = sanitizarBuscaRm(req.busca);
    const { data: tabelasBusca } = await db.from('rm_tabelas').select('id').or(`nome.ilike.%${termo}%,apelido.ilike.%${termo}%`).limit(300);
    idsTabelasFiltro = (tabelasBusca || []).map((t: any) => t.id);
    if (!idsTabelasFiltro || idsTabelasFiltro.length === 0) return { ok: true, relacionamentos: [] };
  }
  let query = db.from('rm_relacionamentos').select('*').order('criado_em', { ascending: false }).limit(limite);
  if (idsTabelasFiltro) query = query.or(`tabela_origem_id.in.(${idsTabelasFiltro.join(',')}),tabela_destino_id.in.(${idsTabelasFiltro.join(',')})`);
  const { data, error } = await query;
  if (error) return { ok: false, erro: error.message };
  const idsTabelas = new Set<string>();
  (data || []).forEach((r: any) => { idsTabelas.add(r.tabela_origem_id); idsTabelas.add(r.tabela_destino_id); });
  const { data: tabelas } = idsTabelas.size ? await db.from('rm_tabelas').select('id,nome,apelido').in('id', [...idsTabelas]) : { data: [] as any[] };
  const mapaTabela = new Map<string, any>((tabelas || []).map((t: any) => [t.id, t]));
  const relacionamentos = (data || []).map((r: any) => ({
    id: r.id,
    tabelaOrigemId: r.tabela_origem_id, tabelaOrigemNome: mapaTabela.get(r.tabela_origem_id)?.nome || '',
    campoOrigem: r.campo_origem,
    tabelaDestinoId: r.tabela_destino_id, tabelaDestinoNome: mapaTabela.get(r.tabela_destino_id)?.nome || '',
    campoDestino: r.campo_destino, tipoJoin: r.tipo_join,
  }));
  return { ok: true, relacionamentos };
}
async function acaoRmAddRelacionamento(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.relacionamentosrm', 'inserir'))) return { ok: false, erro: 'Você não tem permissão para cadastrar relacionamentos do RM.' };
  const campoOrigem = normalizarCamposRm(req.campoOrigem);
  const campoDestino = normalizarCamposRm(req.campoDestino);
  if (!req.tabelaOrigemId || !req.tabelaDestinoId || !campoOrigem || !campoDestino) {
    return { ok: false, erro: 'Preencha tabela e campo de origem e destino.' };
  }
  const registro = {
    id: gerarId(), tabela_origem_id: req.tabelaOrigemId, campo_origem: campoOrigem,
    tabela_destino_id: req.tabelaDestinoId, campo_destino: campoDestino,
    tipo_join: req.tipoJoin === 'INNER' ? 'INNER' : 'LEFT',
  };
  const { error } = await db.from('rm_relacionamentos').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}
// atualiza um relacionamento já existente — tanto o tipo de junção quanto
// a própria definição de quais tabelas/campos se relacionam (o import traz
// um padrão a partir do GLINKSREL; essa ação deixa o admin corrigir/ajustar
// manualmente). Só atualiza os campos que vierem definidos no pedido.
async function acaoRmAtualizarRelacionamento(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.relacionamentosrm', 'editar'))) return { ok: false, erro: 'Você não tem permissão para editar relacionamentos do RM.' };
  const atualizacao: any = {};
  if (req.tipoJoin !== undefined) atualizacao.tipo_join = req.tipoJoin === 'INNER' ? 'INNER' : 'LEFT';
  if (req.tabelaOrigemId !== undefined) atualizacao.tabela_origem_id = req.tabelaOrigemId;
  if (req.tabelaDestinoId !== undefined) atualizacao.tabela_destino_id = req.tabelaDestinoId;
  if (req.campoOrigem !== undefined) {
    const campo = normalizarCamposRm(req.campoOrigem);
    if (!campo) return { ok: false, erro: 'Informe o campo de origem.' };
    atualizacao.campo_origem = campo;
  }
  if (req.campoDestino !== undefined) {
    const campo = normalizarCamposRm(req.campoDestino);
    if (!campo) return { ok: false, erro: 'Informe o campo de destino.' };
    atualizacao.campo_destino = campo;
  }
  const { error } = await db.from('rm_relacionamentos').update(atualizacao).eq('id', req.id);
  if (error) {
    if (String(error.message || '').includes('rm_relacionamentos_unico')) {
      return { ok: false, erro: 'Já existe um relacionamento igual (mesma tabela/campo de origem e destino).' };
    }
    return { ok: false, erro: error.message };
  }
  return { ok: true };
}
async function acaoRmRemoverRelacionamento(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.relacionamentosrm', 'excluir'))) return { ok: false, erro: 'Você não tem permissão para remover relacionamentos do RM.' };
  await db.from('rm_relacionamentos').delete().eq('id', req.id);
  return { ok: true };
}

// importação em lote dos relacionamentos do RM (export GLINKSREL:
// MASTERTABLE;CHILDTABLE;MASTERFIELD;CHILDFIELD) — mesmo esquema em lotes
// da importação do dicionário. ignoreDuplicates:true na upsert final
// preserva o tipo de junção (INNER/LEFT) que o admin já tiver ajustado à
// mão pra um relacionamento que já existia.
async function acaoRmImportarRelacionamentosLote(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.relacionamentosrm', 'inserir'))) {
    return { ok: false, erro: 'Você não tem permissão para importar relacionamentos do RM.' };
  }
  const linhas = (Array.isArray(req.linhas) ? req.linhas : [])
    .map((l: any) => ({
      tabelaOrigem: normalizarNomeRm(l.tabelaOrigem),
      campoOrigem: normalizarCamposRm(l.campoOrigem),
      tabelaDestino: normalizarNomeRm(l.tabelaDestino),
      campoDestino: normalizarCamposRm(l.campoDestino),
    }))
    .filter((l: any) => l.tabelaOrigem && l.campoOrigem && l.tabelaDestino && l.campoDestino);
  if (linhas.length === 0) return { ok: true, relacionamentos: 0 };

  // mesmo padrão do import do dicionário: descobre quem já existe antes de
  // decidir o que precisa de id novo, nunca upserta uma tabela sem saber
  // com certeza o id dela
  const nomesTabelas = [...new Set(linhas.flatMap((l: any) => [l.tabelaOrigem, l.tabelaDestino]))] as string[];
  const { mapa: mapaId, erro: erroExistentes } = await buscarTabelasExistentesRm(nomesTabelas);
  if (erroExistentes) return { ok: false, erro: erroExistentes };

  const nomesFaltando = nomesTabelas.filter((nome) => !mapaId.has(nome));
  if (nomesFaltando.length) {
    const novos = nomesFaltando.map((nome) => ({ id: gerarId(), nome }));
    const { data: inseridos, error: erroInsert } = await db.from('rm_tabelas').insert(novos).select('id,nome');
    if (erroInsert) return { ok: false, erro: erroInsert.message };
    (inseridos || []).forEach((t: any) => mapaId.set(t.nome, t.id));
  }

  const registros = dedupPorChaveRm(
    linhas
      .map((l: any) => {
        const origemId = mapaId.get(l.tabelaOrigem);
        const destinoId = mapaId.get(l.tabelaDestino);
        if (!origemId || !destinoId) return null;
        return { id: gerarId(), tabela_origem_id: origemId, campo_origem: l.campoOrigem, tabela_destino_id: destinoId, campo_destino: l.campoDestino, tipo_join: 'LEFT' };
      })
      .filter(Boolean) as any[],
    (r: any) => `${r.tabela_origem_id}|${r.campo_origem}|${r.tabela_destino_id}|${r.campo_destino}`
  );
  if (registros.length === 0) return { ok: true, relacionamentos: 0 };
  const { error: erroRel } = await db.from('rm_relacionamentos').upsert(registros, {
    onConflict: 'tabela_origem_id,campo_origem,tabela_destino_id,campo_destino',
    ignoreDuplicates: true,
  });
  if (erroRel) return { ok: false, erro: erroRel.message };
  return { ok: true, relacionamentos: registros.length };
}

async function acaoRmListarTabelasAuxiliares(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tabelasauxrm', 'visualizar'))) {
    return { ok: false, erro: 'Você não tem permissão para ver as tabelas auxiliares do RM.' };
  }
  const { data, error } = await db.from('rm_tabelas').select('*').eq('auxiliar', true).order('nome');
  if (error) return { ok: false, erro: error.message };
  return { ok: true, tabelas: (data || []).map(rmTabelaParaApi) };
}
async function acaoRmMarcarAuxiliar(req: any) {
  if (!(await podeAgir(req.contaId, 'cadastros.tabelasauxrm', 'inserir'))) {
    return { ok: false, erro: 'Você não tem permissão para marcar tabelas auxiliares do RM.' };
  }
  const atualizacao = {
    auxiliar: !!req.auxiliar,
    aux_campo_codigo: req.auxCampoCodigo ? normalizarNomeRm(req.auxCampoCodigo) : null,
    aux_campo_descricao: req.auxCampoDescricao ? normalizarNomeRm(req.auxCampoDescricao) : null,
  };
  const { error } = await db.from('rm_tabelas').update(atualizacao).eq('id', req.tabelaId);
  if (error) return { ok: false, erro: error.message };
  return { ok: true };
}

async function acaoRmListarConsultasSalvas(req: any) {
  if (!(await podeAgir(req.contaId, 'utilitarios.sqlrm', 'visualizar'))) {
    return { ok: false, erro: 'Você não tem permissão para ver as consultas salvas.' };
  }
  const { data, error } = await db.from('rm_consultas_salvas').select('*').order('criado_em', { ascending: false }).limit(100);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, consultas: (data || []).map(rmConsultaParaApi) };
}
async function acaoRmSalvarConsulta(req: any) {
  if (!(await podeAgir(req.contaId, 'utilitarios.sqlrm', 'inserir'))) {
    return { ok: false, erro: 'Você não tem permissão para salvar consultas.' };
  }
  if (!req.nome || !req.tabelaPrincipalId || !req.sqlGerado) return { ok: false, erro: 'Preencha nome, tabela principal e gere o SQL antes de salvar.' };
  const { data: conta } = await db.from('contas').select('nome').eq('id', req.contaId).maybeSingle();
  const registro = {
    id: gerarId(), nome: req.nome, tabela_principal_id: req.tabelaPrincipalId,
    config: req.config || {}, sql_gerado: req.sqlGerado, criado_por: conta ? conta.nome : '',
  };
  const { error } = await db.from('rm_consultas_salvas').insert(registro);
  if (error) return { ok: false, erro: error.message };
  return { ok: true, consulta: rmConsultaParaApi(registro) };
}
async function acaoRmRemoverConsulta(req: any) {
  if (!(await podeAgir(req.contaId, 'utilitarios.sqlrm', 'excluir'))) {
    return { ok: false, erro: 'Você não tem permissão para remover consultas salvas.' };
  }
  await db.from('rm_consultas_salvas').delete().eq('id', req.id);
  return { ok: true };
}

/* =========================================================
   Gerador SQL RM — versões PÚBLICAS (sem login), usadas só pela página
   separada gerador-sql-rm.html (link livre, sem acesso ao resto do
   sistema — pedido explícito do usuário, aceitando que qualquer um com o
   link acessa o dicionário de tabelas do RM e pode gerar/baixar consultas).
   Só LEITURA — a página pública não salva/lista/remove consultas
   (rm_consultas_salvas continua exclusivo da tela autenticada). Sem
   contaId, então sem como restringir por Perfil de Acesso; a restrição
   aqui é só "só lê o dicionário do RM", nunca atendimentos/clientes/
   financeiro/etc.
   ========================================================= */
async function acaoRmPublicoListarTabelas(req: any) {
  return nucleoRmListarTabelas(req);
}
async function acaoRmPublicoListarCampos(req: any) {
  return nucleoRmListarCampos(req);
}
async function acaoRmPublicoListarRelacionamentosDe(req: any) {
  return nucleoRmListarRelacionamentosDe(req);
}
/* ---------- entrada HTTP ---------- */
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return jsonResponse({ erro: 'método não suportado' }, 405);

  try {
    const corpo = await req.json();
    const resposta = await rotear(corpo);
    return jsonResponse(resposta);
  } catch (erro) {
    return jsonResponse({ erro: String(erro) }, 500);
  }
});
