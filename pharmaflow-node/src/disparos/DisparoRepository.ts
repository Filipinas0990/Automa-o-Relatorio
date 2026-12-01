import { and, eq, lte, desc, sql, notInArray } from 'drizzle-orm';
import {
  gestorWhatsapp, disparosGrupo, disparosGrupoLog, gruposCache, gruposCacheSync,
  horariosDisparo, farmacias, gestoresTrafego,
} from '../database/schema';
import type {
  GestorWhatsapp, DisparoGrupo, GrupoCache, HorarioDisparo,
} from '../database/schema';
import type { BancoDeDados } from '../compartilhado/tipos';
import type { PausasDosProdutos } from './PausaDeProdutos';
import type { SituacaoDaCampanha } from './pausa';

export type InstanciaStatus = 'open' | 'close' | 'connecting';

/** Ordena e tira repetição — a coluna é um array solto no banco. */
const ordenados = (lista: number[] | null | undefined): number[] =>
  [...new Set((lista ?? []).map(Number))].sort((a, b) => a - b);

/** Acesso às tabelas de disparo em grupos: instância do gestor, disparos, horários e cache de grupos. */
export class DisparoRepository implements PausasDosProdutos {
  constructor(private readonly db: BancoDeDados) {}

  // ── Instância Evolution do gestor ──────────────────────────────────────────

  async getInstancia(gestorId: number): Promise<GestorWhatsapp | null> {
    const [row] = await this.db.select().from(gestorWhatsapp)
      .where(eq(gestorWhatsapp.gestorId, gestorId));
    return row ?? null;
  }

  async criarInstancia(data: {
    gestorId:     number;
    instanceName: string;
    status:       InstanciaStatus;
    qrCode:       string | null;
  }): Promise<GestorWhatsapp> {
    const [row] = await this.db.insert(gestorWhatsapp).values(data).returning();
    return row;
  }

  async atualizarInstancia(
    id:     number,
    campos: Partial<{ status: InstanciaStatus; qrCode: string | null; numeroConectado: string | null }>,
  ): Promise<void> {
    await this.db.update(gestorWhatsapp)
      .set({ ...campos, atualizadoEm: sql`NOW()` })
      .where(eq(gestorWhatsapp.id, id));
  }

  // ── Disparos ───────────────────────────────────────────────────────────────

  async criarDisparo(data: {
    gestorId:      number;
    instanceName:  string | null;
    titulo:        string;
    mensagem:      string;
    midiasJson:    string | null;
    produtosJson:  string | null;
    farmaciaId:    number | null;
    solicitacaoId: number | null;
    gruposJson:   string;
    quando:       'agora' | 'agendado';
    agendadoPara: Date | null;
    repetir:      'nunca' | 'diario' | 'semanal' | 'mensal';
    horariosJson: string | null;
    repetirAte:   Date | null;
    repetirProdutos: boolean;
    permitirFimDeSemana: boolean;
    timezone:     string;
    status:       string;
    proximoEnvio: Date | null;
  }): Promise<DisparoGrupo> {
    const [row] = await this.db.insert(disparosGrupo).values(data).returning();
    return row;
  }

  /**
   * Produtos do último disparo daquele cliente — alimenta o chip "Recentes".
   *
   * Escopado por gestor E por farmácia: sem o gestorId, um gestor veria o que
   * outro anunciou para um cliente que não é dele.
   *
   * Ignora disparo cancelado (não foi ao ar) e os anteriores à migration 0029
   * (produtos_json NULL). Um disparo agendado que ainda não saiu CONTA: para
   * quem está montando a próxima campanha, o que já está na fila é tão
   * relevante quanto o que já foi.
   */
  async ultimosProdutosDaFarmacia(
    gestorId:   number | null,
    farmaciaId: number,
  ): Promise<{ produtosJson: string; criadoEm: Date | null } | null> {
    const [row] = await this.db
      .select({ produtosJson: disparosGrupo.produtosJson, criadoEm: disparosGrupo.criadoEm })
      .from(disparosGrupo)
      .where(and(
        gestorId === null ? undefined : eq(disparosGrupo.gestorId, gestorId),
        eq(disparosGrupo.farmaciaId, farmaciaId),
        sql`${disparosGrupo.produtosJson} IS NOT NULL`,
        sql`${disparosGrupo.status} <> 'cancelado'`,
      ))
      .orderBy(desc(disparosGrupo.criadoEm))
      .limit(1);
    return row?.produtosJson ? { produtosJson: row.produtosJson, criadoEm: row.criadoEm } : null;
  }

  /**
   * A última campanha de CADA cliente do gestor, em uma consulta só.
   *
   * É o que a carteira mostra na linha de quem já teve a lista montada: sem
   * isto o gestor vê o cliente sair do verde e não sabe o que aconteceu com o
   * pedido dele. Cancelada não conta — não vai ao ar, e o pedido volta para a
   * fila. `DISTINCT ON` para não trazer o histórico inteiro e reduzir no Node.
   */
  async ultimaCampanhaPorFarmacia(gestorId: number | null): Promise<Map<number, {
    id:           number;
    status:       string;
    agendadoPara: Date | null;
    proximoEnvio: Date | null;
    ultimoEnvio:  Date | null;
    criadoEm:     Date | null;
    gestorNome:   string | null;
  }>> {
    const resultado = await this.db.execute<{
      farmacia_id:   number;
      id:            number;
      status:        string;
      agendado_para: string | null;
      proximo_envio: string | null;
      ultimo_envio:  string | null;
      criado_em:     string | null;
      gestor_nome:   string | null;
    }>(sql`
      SELECT DISTINCT ON (d.farmacia_id)
             d.farmacia_id, d.id, d.status,
             d.agendado_para, d.proximo_envio, d.ultimo_envio, d.criado_em,
             g.nome AS gestor_nome
      FROM ${disparosGrupo} d
      LEFT JOIN ${gestoresTrafego} g ON g.id = d.gestor_id
      WHERE ${gestorId === null ? sql`TRUE` : sql`d.gestor_id = ${gestorId}`}
        AND d.farmacia_id IS NOT NULL
        AND d.status <> 'cancelado'
      ORDER BY d.farmacia_id, d.criado_em DESC
    `);

    const data = (v: string | null): Date | null => (v ? new Date(v) : null);

    return new Map(resultado.rows.map((r) => [Number(r.farmacia_id), {
      id:           Number(r.id),
      status:       r.status,
      agendadoPara: data(r.agendado_para),
      proximoEnvio: data(r.proximo_envio),
      ultimoEnvio:  data(r.ultimo_envio),
      criadoEm:     data(r.criado_em),
      gestorNome:   r.gestor_nome,
    }]));
  }

  /**
   * Sobrou alguma campanha viva deste pedido? Usado no cancelamento: só o
   * último cancelamento devolve a solicitação para "pendente".
   */
  async temDisparoAtivoDaSolicitacao(solicitacaoId: number): Promise<boolean> {
    const [row] = await this.db
      .select({ id: disparosGrupo.id })
      .from(disparosGrupo)
      .where(and(
        eq(disparosGrupo.solicitacaoId, solicitacaoId),
        sql`${disparosGrupo.status} <> 'cancelado'`,
      ))
      .limit(1);
    return Boolean(row);
  }

  /**
   * A quem cada um destes grupos JÁ pertenceu, segundo o histórico de disparos
   * do próprio gestor.
   *
   * INCIDENTE 2026-08-29: a Farma Fátima (cadastrada como "M.R CARDOSO
   * DROGARIA", sem nome de fachada) não casa por nome com o grupo dela, então
   * a pré-seleção não marca nada e o gestor escolhe na mão numa lista com
   * TODOS os grupos. Ele marcou o "Grupo VIP Drogaria mais Saúde" — de outro
   * cliente — em 8 disparos seguidos, e a oferta de um caiu no grupo do outro.
   *
   * Nome não resolve (73 das 86 farmácias estão sem fachada), mas o histórico
   * sim: esse grupo já tinha recebido 4 disparos da Mais Saúde. Quem já usou o
   * grupo é um fato, não um palpite — é isso que o modal mostra antes de
   * confirmar.
   *
   * REGRA DO DONO (14/10): só conta campanha que AINDA ESTÁ RODANDO no grupo
   * — agendada ou enviando, e com a data de término não vencida. Encerrou
   * (enviado, erro, cancelado ou passou do término), o grupo fica livre para
   * outro cliente. Antes contava o histórico inteiro, e a Santa Mônica
   * Unidade 2 ficou travada num grupo que a Unidade 1 tinha usado e já
   * encerrado.
   */
  async donosDeGrupos(
    gestorId: number | null,
    jids:     string[],
  ): Promise<{ jid: string; farmaciaId: number; nome: string; nomeFachada: string | null }[]> {
    if (jids.length === 0) return [];

    const lista = sql.join(jids.map((j) => sql`${j}`), sql`, `);

    const resultado = await this.db.execute<{
      jid: string; farmacia_id: number; nome: string; nome_fachada: string | null;
    }>(sql`
      SELECT el->>'jid'   AS jid,
             d.farmacia_id AS farmacia_id,
             f.nome        AS nome,
             f.nome_fachada AS nome_fachada
      FROM ${disparosGrupo} d
      JOIN ${farmacias} f ON f.id = d.farmacia_id
      CROSS JOIN LATERAL jsonb_array_elements(d.grupos_json::jsonb) el
      WHERE ${gestorId === null ? sql`TRUE` : sql`d.gestor_id = ${gestorId}`}
        AND d.status IN ('agendado', 'enviando')
        AND (d.repetir_ate IS NULL OR d.repetir_ate > now())
        AND el->>'jid' IN (${lista})
      GROUP BY 1, 2, 3, 4
    `);

    return resultado.rows.map((r) => ({
      jid:         r.jid,
      farmaciaId:  Number(r.farmacia_id),
      nome:        r.nome,
      nomeFachada: r.nome_fachada,
    }));
  }

  async getDisparo(id: number): Promise<DisparoGrupo | null> {
    const [row] = await this.db.select().from(disparosGrupo).where(eq(disparosGrupo.id, id));
    return row ?? null;
  }

  /**
   * Disparos do gestor, mais recentes primeiro, com QUEM programou.
   * `gestorId` null = de todos os gestores (admin).
   *
   * NÃO traz `midias_json` (as imagens em base64, dezenas de MB por disparo):
   * a lista só precisa da contagem, que o Postgres calcula.
   */
  async listarDisparos(gestorId: number | null) {
    return this.db
      .select({
        id:                  disparosGrupo.id,
        gestorId:            disparosGrupo.gestorId,
        gestorNome:          gestoresTrafego.nome,
        titulo:              disparosGrupo.titulo,
        mensagem:            disparosGrupo.mensagem,
        farmaciaId:          disparosGrupo.farmaciaId,
        gruposJson:          disparosGrupo.gruposJson,
        totalMidias:         sql<number>`COALESCE(json_array_length(${disparosGrupo.midiasJson}::json), 0)::int`,
        totalPausados:       sql<number>`cardinality(${disparosGrupo.midiasPausadas})::int`,
        quando:              disparosGrupo.quando,
        repetir:             disparosGrupo.repetir,
        status:              disparosGrupo.status,
        agendadoPara:        disparosGrupo.agendadoPara,
        proximoEnvio:        disparosGrupo.proximoEnvio,
        repetirAte:          disparosGrupo.repetirAte,
        repetirProdutos:     disparosGrupo.repetirProdutos,
        permitirFimDeSemana: disparosGrupo.permitirFimDeSemana,
        ultimoEnvio:         disparosGrupo.ultimoEnvio,
        criadoEm:            disparosGrupo.criadoEm,
      })
      .from(disparosGrupo)
      .leftJoin(gestoresTrafego, eq(gestoresTrafego.id, disparosGrupo.gestorId))
      .where(gestorId === null ? undefined : eq(disparosGrupo.gestorId, gestorId))
      .orderBy(desc(disparosGrupo.criadoEm))
      .limit(gestorId === null ? 300 : 100);
  }

  /** Nome do gestor — o detalhe do disparo mostra quem programou. */
  async nomeDoGestor(gestorId: number): Promise<string | null> {
    const [row] = await this.db.select({ nome: gestoresTrafego.nome })
      .from(gestoresTrafego).where(eq(gestoresTrafego.id, gestorId));
    return row?.nome ?? null;
  }

  /** Agendados cuja hora já chegou — usado pelo scheduler. */
  /**
   * Só os ids: quem envia relê cada disparo na hora (executarDisparo). Trazer
   * a linha inteira carregava o `midias_json` de TODAS as campanhas do horário
   * de uma vez (68 MB às 18:00 de 30/11) e o kernel matava a API por falta de
   * memória no meio do envio — o cursor não era gravado e o mesmo lote de
   * produtos saía de novo na postagem seguinte (Gran Farma, 27–28/11).
   */
  async buscarDisparosPendentes(agora: Date): Promise<{ id: number }[]> {
    return this.db.select({ id: disparosGrupo.id }).from(disparosGrupo).where(
      and(
        eq(disparosGrupo.status, 'agendado'),
        lte(disparosGrupo.proximoEnvio, agora),
      ),
    );
  }

  async atualizarDisparo(
    id:     number,
    campos: Partial<{
      status: string; proximoEnvio: Date | null; ultimoEnvio: Date | null; cursorMidia: number;
      /** Quem perdeu a vez pausado — só o envio escreve (ver fatiarRodizio). */
      midiasPuladas: number[];
    }>,
  ): Promise<void> {
    await this.db.update(disparosGrupo)
      .set({ ...campos, atualizadoEm: sql`NOW()` })
      .where(eq(disparosGrupo.id, id));
  }

  // ── Pausa de produto (migration 0047) ─────────────────────────────────────

  /**
   * O que a regra da pausa precisa saber, SEM trazer as imagens para o Node:
   * o total e o rótulo saem do próprio Postgres. O `midias_json` é convertido
   * uma vez só (LATERAL) — é texto de dezenas de MB.
   */
  async situacaoParaPausa(
    disparoId: number,
    indice:    number,
  ): Promise<(SituacaoDaCampanha & { gestorId: number; rotulo: string | null }) | null> {
    const resultado = await this.db.execute<{
      gestor_id:        number;
      status:           string;
      repetir:          string;
      repetir_produtos: boolean;
      cursor_midia:     number;
      midias_pausadas:  number[] | null;
      midias_puladas:   number[] | null;
      total:            number;
      rotulo:           string | null;
    }>(sql`
      SELECT d.gestor_id, d.status, d.repetir, d.repetir_produtos, d.cursor_midia,
             d.midias_pausadas, d.midias_puladas,
             COALESCE(json_array_length(m.j), 0)::int AS total,
             m.j -> ${indice}::int ->> 'rotulo'      AS rotulo
      FROM ${disparosGrupo} d
      CROSS JOIN LATERAL (SELECT d.midias_json::json AS j) m
      WHERE d.id = ${disparoId}
    `);

    const r = resultado.rows[0];
    if (!r) return null;

    return {
      gestorId:        Number(r.gestor_id),
      status:          r.status,
      repetir:         r.repetir,
      repetirProdutos: Boolean(r.repetir_produtos),
      cursorMidia:     Number(r.cursor_midia ?? 0),
      totalMidias:     Number(r.total ?? 0),
      midiasPausadas:  ordenados(r.midias_pausadas),
      midiasPuladas:   ordenados(r.midias_puladas),
      rotulo:          r.rotulo?.trim() || null,
    };
  }

  /*
   * As duas escritas da pausa são UM update atômico no array — dois cliques
   * (ou duas abas) não se atropelam lendo e regravando a lista.
   *
   * De propósito NÃO mexem em `atualizado_em`: é por ele que o agendador
   * descobre disparo travado em "enviando" (verificarDisparosTravados), e é
   * nele que se lê a hora real de um cancelamento. Pausar não é nenhum dos dois.
   */

  async pausarMidia(disparoId: number, indice: number): Promise<number[]> {
    const [row] = await this.db.update(disparosGrupo)
      .set({
        midiasPausadas: sql`CASE
          WHEN ${indice}::int = ANY(${disparosGrupo.midiasPausadas}) THEN ${disparosGrupo.midiasPausadas}
          ELSE array_append(${disparosGrupo.midiasPausadas}, ${indice}::int)
        END`,
      })
      .where(eq(disparosGrupo.id, disparoId))
      .returning({ pausadas: disparosGrupo.midiasPausadas });
    return ordenados(row?.pausadas);
  }

  async reativarMidia(disparoId: number, indice: number): Promise<number[]> {
    const [row] = await this.db.update(disparosGrupo)
      .set({ midiasPausadas: sql`array_remove(${disparosGrupo.midiasPausadas}, ${indice}::int)` })
      .where(eq(disparosGrupo.id, disparoId))
      .returning({ pausadas: disparosGrupo.midiasPausadas });
    return ordenados(row?.pausadas);
  }

  async registrarLog(data: {
    disparoId: number;
    grupoJid:  string;
    grupoNome: string | null;
    status:    'ok' | 'erro';
    erro:      string | null;
  }): Promise<void> {
    await this.db.insert(disparosGrupoLog).values(data);
  }

  async logsDoDisparo(disparoId: number) {
    return this.db.select().from(disparosGrupoLog)
      .where(eq(disparosGrupoLog.disparoId, disparoId))
      .orderBy(desc(disparosGrupoLog.enviadoEm));
  }

  // ── Horários pré-definidos (migration 0022) ────────────────────────────────

  async listarHorarios(gestorId: number): Promise<HorarioDisparo[]> {
    return this.db.select().from(horariosDisparo)
      .where(eq(horariosDisparo.gestorId, gestorId))
      .orderBy(horariosDisparo.horario);
  }

  /** Cria (ou ignora, se aquele horário já estiver na lista). */
  async criarHorario(gestorId: number, horario: string, rotulo: string | null): Promise<void> {
    await this.db.insert(horariosDisparo)
      .values({ gestorId, horario, rotulo })
      .onConflictDoNothing();
  }

  /** Semeia os horários padrão — só na primeira vez que o gestor abre a lista. */
  async criarHorariosPadrao(gestorId: number, horarios: string[]): Promise<void> {
    if (horarios.length === 0) return;
    await this.db.insert(horariosDisparo)
      .values(horarios.map((horario) => ({ gestorId, horario, rotulo: null })))
      .onConflictDoNothing();
  }

  /** Remove, mas só se o horário for daquele gestor. */
  async removerHorario(gestorId: number, id: number): Promise<boolean> {
    const removidos = await this.db.delete(horariosDisparo)
      .where(and(eq(horariosDisparo.id, id), eq(horariosDisparo.gestorId, gestorId)))
      .returning({ id: horariosDisparo.id });
    return removidos.length > 0;
  }

  // ── Disparos travados ──────────────────────────────────────────────────────

  /**
   * Disparos parados em "enviando" há tempo demais. Acontece quando a API cai
   * no meio do envio, ou quando o callback do motor de campanhas nunca chega:
   * sem isso o disparo fica "enviando" para sempre e ninguém percebe que a
   * oferta não foi ao ar.
   */
  /** Só id e hora: o detector não precisa das imagens (ver buscarDisparosPendentes). */
  async buscarDisparosTravados(limite: Date): Promise<{ id: number; atualizadoEm: Date | null }[]> {
    return this.db.select({ id: disparosGrupo.id, atualizadoEm: disparosGrupo.atualizadoEm }).from(disparosGrupo).where(
      and(
        eq(disparosGrupo.status, 'enviando'),
        lte(disparosGrupo.atualizadoEm, limite),
      ),
    );
  }

  // ── Cache de grupos (migration 0020) ───────────────────────────────────────

  /** Grupos cacheados de uma instância, já em ordem alfabética. */
  async listarGruposCache(instanceName: string): Promise<GrupoCache[]> {
    return this.db.select().from(gruposCache)
      .where(eq(gruposCache.instanceName, instanceName))
      .orderBy(gruposCache.nome);
  }

  /** Quando esta instância foi sincronizada por inteiro (null = nunca). */
  async getSyncGrupos(instanceName: string): Promise<{ sincronizadoEm: Date; erro: string | null } | null> {
    const [row] = await this.db.select().from(gruposCacheSync)
      .where(eq(gruposCacheSync.instanceName, instanceName));
    return row ? { sincronizadoEm: row.sincronizadoEm, erro: row.erro } : null;
  }

  /**
   * Substitui o cache da instância pela lista recém-buscada na Evolution.
   * Numa transação: some quem saiu do WhatsApp, entra/atualiza o resto e o
   * carimbo de sincronização — assim ninguém lê um estado pela metade.
   */
  async salvarGruposCache(
    instanceName: string,
    grupos: { jid: string; nome: string; participantes: number | null }[],
  ): Promise<Date> {
    const agora = new Date();

    await this.db.transaction(async (tx) => {
      const jids = grupos.map((g) => g.jid);
      await tx.delete(gruposCache).where(
        jids.length > 0
          ? and(eq(gruposCache.instanceName, instanceName), notInArray(gruposCache.jid, jids))
          : eq(gruposCache.instanceName, instanceName),
      );

      if (grupos.length > 0) {
        await tx.insert(gruposCache)
          .values(grupos.map((g) => ({ instanceName, ...g, atualizadoEm: agora })))
          .onConflictDoUpdate({
            target: [gruposCache.instanceName, gruposCache.jid],
            set: {
              nome:          sql`excluded.nome`,
              participantes: sql`excluded.participantes`,
              atualizadoEm:  agora,
            },
          });
      }

      await tx.insert(gruposCacheSync)
        .values({ instanceName, sincronizadoEm: agora, erro: null })
        .onConflictDoUpdate({
          target: gruposCacheSync.instanceName,
          set:    { sincronizadoEm: agora, erro: null },
        });
    });

    return agora;
  }

  /**
   * Marca que a sincronização falhou, sem apagar o cache: é melhor mostrar a
   * lista de 40 min atrás do que uma tela vazia porque a Evolution caiu.
   *
   * De propósito só ATUALIZA: se a instância nunca sincronizou, não existe
   * lista antiga para exibir, e criar o registro aqui faria a próxima consulta
   * achar que o cache está fresco e devolver "nenhum grupo" em vez do erro.
   */
  async registrarErroSyncGrupos(instanceName: string, erro: string): Promise<void> {
    await this.db.update(gruposCacheSync)
      .set({ erro })
      .where(eq(gruposCacheSync.instanceName, instanceName));
  }
}
