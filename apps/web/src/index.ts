export {
  GithubExternalStatusProvider,
  createGithubExternalStatusProviderFromEnv,
  externalStatusCanGrantAuthority,
  externalStatusCanInvokeModel,
  type ExternalCiState,
  type ExternalCiStatusV1,
  type ExternalPullRequestStatusV1,
  type ExternalStatusContext,
  type ExternalStatusProvider,
  type ExternalStatusSnapshotV1,
  type ExternalStatusState,
  type GithubExternalStatusProviderOptions,
} from './external-status.js';

export {
  coreHomeSnapshotCanGrantAuthority,
  coreHomeSnapshotCanMutateState,
  createCoreHomeSnapshotV1,
  dashboardRefreshCanInvokeModel,
  type CoreHomeAttentionItemV1,
  type CoreHomeAttentionKind,
  type CoreHomeAttentionSeverity,
  type CoreHomeAttentionSummaryView,
  type CoreHomeAuthoritySummaryView,
  type CoreHomeBindingState,
  type CoreHomeContinuitySummaryView,
  type CoreHomeCurrentWorkView,
  type CoreHomeEconomyRoleEligibilityView,
  type CoreHomeEconomyView,
  type CoreHomeFindingSummaryView,
  type CoreHomeFreshness,
  type CoreHomeProjectContextView,
  type CoreHomeRecentRunView,
  type CoreHomeRoleBindingHealthView,
  type CoreHomeSnapshotInput,
  type CoreHomeSnapshotV1,
  type CoreHomeSystemHealthView,
  type CoreHomeSystemState,
  type CoreHomeUsageWindowKind,
  type CoreHomeUsageWindowView,
  type CoreHomeWorkState,
} from './home.js';

export {
  DEFAULT_CORE_HOME_UI_PREFERENCES,
  coreHomeAttentionSeverityVisible,
  coreHomeTimestampInWindow,
  coreHomeUiPreferencesCanGrantAuthority,
  coreHomeUiPreferencesCanInvokeModel,
  parseCoreHomeUiPreferences,
  serializeCoreHomeUiPreferences,
  type CoreHomeAttentionFilter,
  type CoreHomeTimeWindow,
  type CoreHomeUiPreferencesV1,
} from './home-preferences.js';

export {
  buildOperationsConsoleSnapshot,
  operationsConsoleCanExposeRawCause,
  operationsConsoleCanGrantAuthority,
  operationsConsoleCanInvokeModel,
  type OperationsConsoleErrorView,
  type OperationsConsoleOptions,
  type OperationsConsoleReadSource,
  type OperationsConsoleRoleUsageView,
  type OperationsConsoleRoutingView,
  type OperationsConsoleSnapshotV1,
} from './operations-console.js';

export {
  buildManagementSnapshot,
  createManagementIntent,
  parseManagementIntent,
  uiDisconnectCanChangeWorkflowExecution,
  webCanExecuteManagementIntent,
  type HumanApprovalView,
  type ManagementIntent,
  type ManagementIntentKind,
  type ManagementReadSource,
  type ManagementRunView,
  type ManagementSnapshot,
} from './management.js';

export {
  DashboardReadModel,
  MissingDashboardDatabaseError,
  type DashboardHomeOptions,
  type DashboardArtifact,
  type DashboardEvent,
  type DashboardModelAggregate,
  type DashboardModelCall,
  type DashboardRun,
  projectDashboardRuntimeErrors,
  type DashboardRunDetail,
  type DashboardRuntimeError,
  type DashboardSummary,
  type DashboardUsageWindowOptions,
} from './read-model.js';

export {
  createDashboardServer,
  readBoundedInteger,
  readLimit,
  startDashboardServer,
  writeHtml,
  writeJson,
  type DashboardModule,
  type DashboardModuleContext,
  type DashboardServerOptions,
  type StartedDashboardServer,
} from './server.js';

export interface WebFoundationInfo {
  readonly name: 'freehighlander-web';
  readonly mode: 'read-only-dashboard';
  readonly managementMode: 'client-only-management';
  readonly executionOwnership: 'control-plane';
  readonly mutationAuthority: 'none';
  readonly v3Authority: 'ENABLED';
}

export function getWebFoundationInfo(): WebFoundationInfo {
  return {
    name: 'freehighlander-web',
    mode: 'read-only-dashboard',
    managementMode: 'client-only-management',
    executionOwnership: 'control-plane',
    mutationAuthority: 'none',
    v3Authority: 'ENABLED',
  };
}

export {
  createOperatorAuthorityProfileV1,
  evaluateOperatorAuthorityCapabilityV1,
  operatorAuthorityProfileCanGrantAuthority,
  type OperatorAuthorityActivationGate,
  type OperatorAuthorityCapability,
  type OperatorAuthorityCapabilityDecision,
  type OperatorAuthorityProfileV1,
  type OperatorAuthoritySelectionInput,
} from './operator-authority-profile.js';

export {
  OPERATOR_AUTHORITY_PERMISSIONS_HTML,
  authorityPermissionsPageCanForgeApprovalEvidence,
  authorityPermissionsPageRequiresControlPlane,
} from './operator-authority-permissions-ui.js';
