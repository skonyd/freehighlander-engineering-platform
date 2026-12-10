import type { ServerResponse } from 'node:http';

import {
  buildOperationsConsoleSnapshot,
  readBoundedInteger,
  readLimit,
  writeHtml as html,
  writeJson as json,
  type DashboardModule,
  type DashboardModuleContext,
} from '@freehighlander/web';

import { renderFhKuikaAreaHtml } from './kuika-area-ui.js';
import { FH_KUIKA_BLUEPRINTS_HTML } from './kuika-blueprint-ui.js';
import {
  getFhKuikaCuratedBlueprintV1,
  getFhKuikaCuratedBlueprintsV1,
} from './kuika-blueprint-catalog.js';
import {
  createFhKuikaBlueprintWorkflowDraftV1,
  simulateFhKuikaBlueprintV1,
} from './kuika-blueprint-draft.js';
import {
  buildFhKuikaBlueprintCatalogViewV1,
  buildFhKuikaBlueprintDetailViewV1,
} from './kuika-blueprint-view.js';
import { collectFhKuikaBlueprintUsageObservationsV1 } from './kuika-blueprint-telemetry.js';
import { FH_KUIKA_MODULE_HTML } from './kuika-module-ui.js';
import { FH_KUIKA_WORKBENCH_HTML } from './kuika-workbench-ui.js';
import { FH_KUIKA_ROLE_MARKETPLACE_HTML } from './kuika-role-marketplace-ui.js';
import {
  buildFhKuikaSolutionPackInstallPlanV1,
  getFhKuikaMarketplaceRoleV1,
  getFhKuikaSolutionPackV1,
  listFhKuikaMarketplaceRolesV1,
  listFhKuikaSolutionPacksV1,
} from './kuika-role-marketplace.js';
import { FH_KUIKA_WORKFLOW_STUDIO_HTML } from './kuika-workflow-ui.js';
import { validateFhKuikaWorkflowDraftDefinitionV1 } from './kuika-workflow-draft.js';
import { simulateFhKuikaWorkflowDraftV1 } from './kuika-workflow-simulation.js';
import { buildFhKuikaWorkflowVersionDiffV1 } from './kuika-workflow-diff.js';
import { buildFhKuikaWorkflowPublicationCandidateV1 } from './kuika-workflow-publication.js';
import { buildFhKuikaWorkflowReplayPreviewV1 } from './kuika-workflow-replay.js';
import { buildFhKuikaWorkbenchSnapshotV1, type FhKuikaWorkbenchMode } from './kuika-workbench.js';
import { FH_KUIKA_OPERATIONS_HTML } from './kuika-operations-ui.js';
import { FH_KUIKA_APPROVALS_HTML } from './kuika-approval-ui.js';
import { buildFhKuikaApprovalInboxV1 } from './kuika-approval-inbox.js';
import { FH_KUIKA_CONNECTOR_HUB_HTML } from './kuika-connector-ui.js';
import { FH_KUIKA_ROUTINES_HTML } from './kuika-routine-ui.js';
import {
  getFhKuikaRoutineTemplateV1,
  listFhKuikaRoutineTemplatesV1,
} from './kuika-routine-catalog.js';
import {
  adaptFhKuikaExternalRoutineEventV1,
  prepareFhKuikaRoutineDispatchV1,
} from './kuika-routine-dispatch.js';
import { buildFhKuikaRoutineActivationPlanV1 } from './kuika-routines.js';
import {
  createFhKuikaRoutineTelemetryObservationV1,
  summarizeFhKuikaRoutineTelemetryV1,
} from './kuika-routine-telemetry.js';
import { FH_KUIKA_ROUTING_HTML } from './kuika-routing-ui.js';
import {
  buildFhKuikaKnowledgeRetrievalPlanV1,
  createFhKuikaKnowledgeQueryV1,
} from './kuika-knowledge-contract.js';
import { createFhKuikaDashboardKnowledgeSourceV1 } from './kuika-knowledge-dashboard-source.js';
import {
  retrieveFhKuikaKnowledgeV1,
  type FhKuikaKnowledgeLineageSourceV1,
} from './kuika-knowledge-retriever.js';
import { FH_KUIKA_KNOWLEDGE_EXPLORER_HTML } from './kuika-knowledge-ui.js';
import {
  createFhKuikaRoutingSimulationRequestV1,
  simulateFhKuikaRoutingScenarioV1,
  type FhKuikaRoutingSimulationInputV1,
} from './kuika-routing-simulation.js';
import { evaluateFhKuikaRoutingWithTelemetryV1 } from './kuika-routing-telemetry.js';
import {
  getFhKuikaConnectorCatalogItemV1,
  listFhKuikaConnectorCatalogV1,
} from './kuika-connector-catalog.js';
import { buildFhKuikaConnectorInstallReviewV1 } from './kuika-connector-install-review.js';
import { createFhKuikaConnectorCredentialConfigDraftV1 } from './kuika-connector-credential-config.js';
import { buildFhKuikaRunDetailV1 } from './kuika-run-detail.js';

export interface FhKuikaWebModuleOptions {
  readonly knowledgeSource?: FhKuikaKnowledgeLineageSourceV1;
}

/** FH-KUIKA dashboard routes, mounted on the core read-only dashboard server. */
export function createFhKuikaWebModule(options: FhKuikaWebModuleOptions = {}): DashboardModule {
  return {
    id: 'fh-kuika',
    handle: (context) => handleFhKuikaRequest(context, options.knowledgeSource),
  };
}

async function handleFhKuikaRequest(
  { response, url, method, readModel }: DashboardModuleContext,
  knowledgeSource: FhKuikaKnowledgeLineageSourceV1 | undefined,
): Promise<boolean> {
  if (url.pathname === '/modules/fh-kuika' || url.pathname === '/modules/fh-kuika/') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_MODULE_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/workbench') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_WORKBENCH_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/operate') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_OPERATIONS_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/approvals') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_APPROVALS_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/build') {
    html(response, method === 'HEAD' ? '' : renderFhKuikaAreaHtml('BUILD'));
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/integrate/connectors') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_CONNECTOR_HUB_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/build/roles') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_ROLE_MARKETPLACE_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/build/workflows') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_WORKFLOW_STUDIO_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/build/blueprints') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_BLUEPRINTS_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/integrate/routines') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_ROUTINES_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/integrate/routing') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_ROUTING_HTML);
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/integrate') {
    html(response, method === 'HEAD' ? '' : renderFhKuikaAreaHtml('INTEGRATE'));
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/knowledge') {
    html(response, method === 'HEAD' ? '' : renderFhKuikaAreaHtml('KNOWLEDGE'));
    return true;
  }

  if (url.pathname === '/modules/fh-kuika/knowledge/explorer') {
    html(response, method === 'HEAD' ? '' : FH_KUIKA_KNOWLEDGE_EXPLORER_HTML);
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/blueprints') {
    const observations = readModel.health().databaseExists
      ? collectFhKuikaBlueprintUsageObservationsV1(readModel)
      : [];
    json(
      response,
      200,
      buildFhKuikaBlueprintCatalogViewV1(getFhKuikaCuratedBlueprintsV1(), observations),
    );
    return true;
  }

  const blueprintRoute = parseFhKuikaBlueprintRoute(url.pathname);
  if (blueprintRoute) {
    const blueprint = getFhKuikaCuratedBlueprintV1(blueprintRoute.blueprintId);
    if (!blueprint) {
      json(response, 404, {
        error: 'blueprint_not_found',
        blueprintId: blueprintRoute.blueprintId,
      });
      return true;
    }
    if (blueprintRoute.resource === 'draft') {
      json(response, 200, createFhKuikaBlueprintWorkflowDraftV1(blueprint));
      return true;
    }
    if (blueprintRoute.resource === 'simulation') {
      json(response, 200, simulateFhKuikaBlueprintV1(blueprint));
      return true;
    }

    const observations = readModel.health().databaseExists
      ? collectFhKuikaBlueprintUsageObservationsV1(readModel)
      : [];
    json(response, 200, buildFhKuikaBlueprintDetailViewV1(blueprint, observations));
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/roles') {
    json(response, 200, { roles: listFhKuikaMarketplaceRolesV1() });
    return true;
  }

  const marketplaceRoleRoute = parseFhKuikaMarketplaceRoleRoute(url.pathname);
  if (marketplaceRoleRoute) {
    const role = getFhKuikaMarketplaceRoleV1(marketplaceRoleRoute.roleId);
    if (!role) {
      json(response, 404, {
        error: 'role_not_found',
        roleId: marketplaceRoleRoute.roleId,
      });
      return true;
    }
    json(response, 200, { role });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/solution-packs') {
    json(response, 200, { packs: listFhKuikaSolutionPacksV1() });
    return true;
  }

  const solutionPackRoute = parseFhKuikaSolutionPackRoute(url.pathname);
  if (solutionPackRoute) {
    const pack = getFhKuikaSolutionPackV1(solutionPackRoute.packId);
    if (!pack) {
      json(response, 404, {
        error: 'solution_pack_not_found',
        packId: solutionPackRoute.packId,
      });
      return true;
    }
    const availableRoleRefs = listFhKuikaMarketplaceRolesV1().map(
      (role) => role.id + '@' + role.version,
    );
    const plan = buildFhKuikaSolutionPackInstallPlanV1(pack, availableRoleRefs, []);
    json(response, 200, { pack, plan });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/routines') {
    json(response, 200, { routines: listFhKuikaRoutineTemplatesV1() });
    return true;
  }

  const routineRoute = parseFhKuikaRoutineRoute(url.pathname);
  if (routineRoute) {
    const routine = getFhKuikaRoutineTemplateV1(routineRoute.routineId);
    if (!routine) {
      json(response, 404, {
        error: 'routine_not_found',
        routineId: routineRoute.routineId,
      });
      return true;
    }

    if (routineRoute.resource === 'plan') {
      const plan = buildFhKuikaRoutineActivationPlanV1(
        routine,
        url.searchParams.getAll('connector'),
      );
      json(response, 200, { plan });
      return true;
    }

    if (routineRoute.resource === 'telemetry-preview') {
      const kind = (url.searchParams.get('kind') ?? '').toUpperCase();
      if (
        ![
          'WEBHOOK',
          'GIT_EVENT',
          'CI_EVENT',
          'RELEASE_EVENT',
          'INCIDENT_EVENT',
          'SECURITY_EVENT',
        ].includes(kind)
      ) {
        json(response, 400, { error: 'invalid_routine_event_kind', kind });
        return true;
      }

      const triggerEvent = adaptFhKuikaExternalRoutineEventV1(
        kind as
          | 'WEBHOOK'
          | 'GIT_EVENT'
          | 'CI_EVENT'
          | 'RELEASE_EVENT'
          | 'INCIDENT_EVENT'
          | 'SECURITY_EVENT',
        {
          source: url.searchParams.get('source') ?? '',
          event: url.searchParams.get('event') ?? '',
          occurredAt: url.searchParams.get('occurredAt') ?? '',
          payload: url.searchParams.get('payload') ?? '',
        },
      );
      const candidate = prepareFhKuikaRoutineDispatchV1(
        routine,
        triggerEvent,
        url.searchParams.getAll('connector'),
      );
      const retryAttempt = Number(url.searchParams.get('retryAttempt') ?? '0');
      const failureCode = url.searchParams.get('failureCode') ?? undefined;
      const nextRetryAt = url.searchParams.get('nextRetryAt') ?? undefined;
      const observation = createFhKuikaRoutineTelemetryObservationV1({
        candidate,
        observedAt: triggerEvent.occurredAt,
        retryAttempt,
        ...(failureCode === undefined ? {} : { failureCode }),
        ...(nextRetryAt === undefined ? {} : { nextRetryAt }),
      });
      json(response, 200, {
        observation,
        summary: summarizeFhKuikaRoutineTelemetryV1(routine.id, [observation]),
      });
      return true;
    }

    if (routineRoute.resource === 'dispatch-preview') {
      const kind = (url.searchParams.get('kind') ?? '').toUpperCase();
      if (
        ![
          'WEBHOOK',
          'GIT_EVENT',
          'CI_EVENT',
          'RELEASE_EVENT',
          'INCIDENT_EVENT',
          'SECURITY_EVENT',
        ].includes(kind)
      ) {
        json(response, 400, { error: 'invalid_routine_event_kind', kind });
        return true;
      }

      const triggerEvent = adaptFhKuikaExternalRoutineEventV1(
        kind as
          | 'WEBHOOK'
          | 'GIT_EVENT'
          | 'CI_EVENT'
          | 'RELEASE_EVENT'
          | 'INCIDENT_EVENT'
          | 'SECURITY_EVENT',
        {
          source: url.searchParams.get('source') ?? '',
          event: url.searchParams.get('event') ?? '',
          occurredAt: url.searchParams.get('occurredAt') ?? '',
          payload: url.searchParams.get('payload') ?? '',
          ...(url.searchParams.get('repository')
            ? { repository: url.searchParams.get('repository') as string }
            : {}),
          ...(url.searchParams.get('exactRevision')
            ? { exactRevision: url.searchParams.get('exactRevision') as string }
            : {}),
        },
      );

      json(response, 200, {
        candidate: prepareFhKuikaRoutineDispatchV1(
          routine,
          triggerEvent,
          url.searchParams.getAll('connector'),
        ),
      });
      return true;
    }

    json(response, 200, { routine });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/routing/simulate') {
    const input = readFhKuikaRoutingSimulationInputOrRespond(url, response);
    if (!input) return true;
    json(response, 200, { decision: simulateFhKuikaRoutingScenarioV1(input) });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/routing/telemetry-preview') {
    const input = readFhKuikaRoutingSimulationInputOrRespond(url, response);
    if (!input) return true;
    const request = createFhKuikaRoutingSimulationRequestV1(input);
    const home = readModel.homeSnapshot();
    const result = evaluateFhKuikaRoutingWithTelemetryV1(
      request,
      readModel.modelAggregates(500),
      home.roleBindings,
    );
    json(response, 200, { result });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/workflows/validate') {
    const definition = readWorkflowDefinition(url);
    json(response, 200, validateFhKuikaWorkflowDraftDefinitionV1(definition));
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/workflows/simulate') {
    const definition = readWorkflowDefinition(url);
    json(response, 200, simulateFhKuikaWorkflowDraftV1(definition));
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/workflows/diff') {
    const definition = readWorkflowDefinition(url);
    json(response, 200, buildFhKuikaWorkflowVersionDiffV1(null, definition));
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/knowledge/query') {
    const mode = (url.searchParams.get('mode') ?? 'HYBRID').toUpperCase();
    if (
      ![
        'EXACT_ENTITY',
        'EXACT_REVISION',
        'LINEAGE_TRAVERSAL',
        'EVIDENCE_LOOKUP',
        'HYBRID',
      ].includes(mode)
    ) {
      json(response, 400, { error: 'invalid_knowledge_query_mode', mode });
      return true;
    }

    const entityId = url.searchParams.get('entityId');
    const query = createFhKuikaKnowledgeQueryV1({
      text: url.searchParams.get('text') ?? '',
      mode: mode as NonNullable<Parameters<typeof createFhKuikaKnowledgeQueryV1>[0]['mode']>,
      ...(entityId === null ? {} : { entityId }),
      includeSemanticDiscovery: url.searchParams.get('semantic') === 'true',
      maxDepth: readBoundedInteger(url, 'maxDepth', 4, 0, 10),
      resultLimit: readBoundedInteger(url, 'resultLimit', 25, 1, 100),
    });
    const plan = buildFhKuikaKnowledgeRetrievalPlanV1(query);
    const effectiveKnowledgeSource =
      knowledgeSource ??
      (readModel.health().databaseExists
        ? createFhKuikaDashboardKnowledgeSourceV1(readModel)
        : undefined);

    if (!effectiveKnowledgeSource) {
      json(response, 200, {
        sourceAvailable: false,
        plan,
        retrieval: null,
        authority: 'NONE',
      });
      return true;
    }

    json(response, 200, {
      sourceAvailable: true,
      plan,
      retrieval: retrieveFhKuikaKnowledgeV1(effectiveKnowledgeSource, query),
      authority: 'NONE',
    });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/workflows/publish-preview') {
    const definition = readWorkflowDefinition(url);
    json(response, 200, buildFhKuikaWorkflowPublicationCandidateV1(null, definition));
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/workflows/replay') {
    const runId = url.searchParams.get('runId') ?? '';
    const preview = buildFhKuikaWorkflowReplayPreviewV1(readModel, runId, readLimit(url, 5_000));
    if (!preview) {
      json(response, 404, { error: 'run_not_found', runId });
      return true;
    }
    json(response, 200, preview);
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/workbench') {
    const rawMode = (url.searchParams.get('mode') ?? 'ASK').toUpperCase();
    if (!['ASK', 'PLAN', 'EXECUTE', 'REVIEW'].includes(rawMode)) {
      json(response, 400, { error: 'invalid_workbench_mode', mode: rawMode });
      return true;
    }
    json(
      response,
      200,
      buildFhKuikaWorkbenchSnapshotV1(readModel.homeSnapshot(), rawMode as FhKuikaWorkbenchMode, {
        evidenceIds: url.searchParams.getAll('evidenceId'),
      }),
    );
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/operate') {
    json(
      response,
      200,
      buildOperationsConsoleSnapshot(readModel, {
        recentRunLimit: readLimit(url, 20),
      }),
    );
    return true;
  }

  const kuikaRunRoute = parseFhKuikaRunRoute(url.pathname);
  if (kuikaRunRoute) {
    const detail = buildFhKuikaRunDetailV1(readModel, kuikaRunRoute.runId, readLimit(url, 1_000));
    if (!detail) {
      json(response, 404, { error: 'run_not_found', runId: kuikaRunRoute.runId });
      return true;
    }
    json(response, 200, detail);
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/connectors') {
    json(response, 200, { connectors: listFhKuikaConnectorCatalogV1() });
    return true;
  }

  const connectorRoute = parseFhKuikaConnectorRoute(url.pathname);
  if (connectorRoute) {
    const connector = getFhKuikaConnectorCatalogItemV1(connectorRoute.connectorId);
    if (!connector) {
      json(response, 404, {
        error: 'connector_not_found',
        connectorId: connectorRoute.connectorId,
      });
      return true;
    }
    if (connectorRoute.resource === 'credential-config') {
      json(response, 200, {
        credentialConfig: createFhKuikaConnectorCredentialConfigDraftV1(connector),
      });
      return true;
    }
    json(response, 200, { review: buildFhKuikaConnectorInstallReviewV1(connector) });
    return true;
  }

  if (url.pathname === '/api/modules/fh-kuika/approvals') {
    json(response, 200, buildFhKuikaApprovalInboxV1(readModel));
    return true;
  }

  return false;
}

function readFhKuikaRoutingSimulationInputOrRespond(
  url: URL,
  response: ServerResponse,
): FhKuikaRoutingSimulationInputV1 | null {
  try {
    return readFhKuikaRoutingSimulationInput(url);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'invalid routing simulation input';
    json(response, 400, { error: 'invalid_routing_simulation_input', message });
    return null;
  }
}

function readFhKuikaRoutingSimulationInput(url: URL): FhKuikaRoutingSimulationInputV1 {
  const risk = (url.searchParams.get('risk') ?? 'HIGH').toUpperCase();
  const data = (url.searchParams.get('data') ?? 'INTERNAL').toUpperCase();
  const preferredHealth = (url.searchParams.get('preferredHealth') ?? 'AVAILABLE').toUpperCase();
  const context = Number(url.searchParams.get('context') ?? '50000');

  if (!['NORMAL', 'HIGH', 'CRITICAL'].includes(risk)) {
    throw new Error('invalid routing risk: ' + risk);
  }
  if (!['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'SECRET'].includes(data)) {
    throw new Error('invalid routing data class: ' + data);
  }
  if (
    ![
      'AVAILABLE',
      'RATE_LIMITED',
      'QUOTA_EXHAUSTED',
      'PROVIDER_UNAVAILABLE',
      'AUTH_FAILED',
      'UNKNOWN',
    ].includes(preferredHealth)
  ) {
    throw new Error('invalid routing health: ' + preferredHealth);
  }
  if (!Number.isInteger(context) || context < 1 || context > 10_000_000) {
    throw new Error('routing context must be an integer between 1 and 10000000');
  }

  return {
    riskTier: risk as NonNullable<FhKuikaRoutingSimulationInputV1['riskTier']>,
    dataClassification: data as NonNullable<FhKuikaRoutingSimulationInputV1['dataClassification']>,
    requiredContextTokens: context,
    preferredHealth: preferredHealth as NonNullable<
      FhKuikaRoutingSimulationInputV1['preferredHealth']
    >,
  };
}

function readWorkflowDefinition(url: URL) {
  const raw = url.searchParams.get('definition');
  if (!raw) throw new Error('workflow definition query parameter is required');
  if (raw.length > 100_000) throw new Error('workflow definition query parameter is too large');

  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('workflow definition must be an object');
  }

  return parsed as Parameters<typeof validateFhKuikaWorkflowDraftDefinitionV1>[0];
}

function parseFhKuikaMarketplaceRoleRoute(pathname: string): {
  readonly roleId: string;
} | null {
  const match = /^\/api\/modules\/fh-kuika\/roles\/([^/]+)$/.exec(pathname);
  if (!match?.[1]) return null;
  return { roleId: decodeURIComponent(match[1]) };
}

function parseFhKuikaSolutionPackRoute(pathname: string): {
  readonly packId: string;
} | null {
  const pattern = /^\/api\/modules\/fh-kuika\/solution-packs\/([^/]+)(?:\/plan)?$/;
  const match = pattern.exec(pathname);
  if (!match?.[1]) return null;
  return { packId: decodeURIComponent(match[1]) };
}

function parseFhKuikaRoutineRoute(pathname: string): {
  readonly routineId: string;
  readonly resource: 'detail' | 'plan' | 'dispatch-preview' | 'telemetry-preview';
} | null {
  const match =
    /^\/api\/modules\/fh-kuika\/routines\/([^/]+)(?:\/(plan|dispatch-preview|telemetry-preview))?$/.exec(
      pathname,
    );
  if (!match?.[1]) return null;
  return {
    routineId: decodeURIComponent(match[1]),
    resource: (match[2] ?? 'detail') as
      'detail' | 'plan' | 'dispatch-preview' | 'telemetry-preview',
  };
}

function parseFhKuikaBlueprintRoute(pathname: string): {
  readonly blueprintId: string;
  readonly resource: 'detail' | 'draft' | 'simulation';
} | null {
  const match = /^\/api\/modules\/fh-kuika\/blueprints\/([^/]+)(?:\/(draft|simulation))?$/.exec(
    pathname,
  );
  if (!match?.[1]) return null;
  return {
    blueprintId: decodeURIComponent(match[1]),
    resource: (match[2] ?? 'detail') as 'detail' | 'draft' | 'simulation',
  };
}

function parseFhKuikaConnectorRoute(pathname: string): {
  readonly connectorId: string;
  readonly resource: 'review' | 'credential-config';
} | null {
  const match = /^\/api\/modules\/fh-kuika\/connectors\/([^/]+)\/(review|credential-config)$/.exec(
    pathname,
  );
  if (!match?.[1] || !match[2]) return null;
  return {
    connectorId: decodeURIComponent(match[1]),
    resource: match[2] as 'review' | 'credential-config',
  };
}

function parseFhKuikaRunRoute(pathname: string): { readonly runId: string } | null {
  const match = /^\/api\/modules\/fh-kuika\/runs\/([^/]+)$/.exec(pathname);
  if (!match?.[1]) return null;
  return { runId: decodeURIComponent(match[1]) };
}
