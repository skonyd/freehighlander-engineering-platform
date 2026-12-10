import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createDashboardServer,
  startDashboardServer,
  type DashboardServerOptions,
} from '@freehighlander/web';

import { createFhKuikaWebModule, type FhKuikaWebModuleOptions } from './web/module.js';

export type KuikaDashboardServerOptions = DashboardServerOptions & FhKuikaWebModuleOptions;

function withKuikaModule(options: KuikaDashboardServerOptions): DashboardServerOptions {
  const { knowledgeSource, modules = [], ...rest } = options;
  return {
    ...rest,
    modules: [
      ...modules,
      createFhKuikaWebModule(knowledgeSource === undefined ? {} : { knowledgeSource }),
    ],
  };
}

/** Core read-only dashboard with the optional FH-KUIKA module mounted. */
export function createKuikaDashboardServer(options: KuikaDashboardServerOptions = {}) {
  return createDashboardServer(withKuikaModule(options));
}

export function startKuikaDashboardServer(
  options: KuikaDashboardServerOptions & { readonly host?: string; readonly port?: number } = {},
) {
  return startDashboardServer(withKuikaModule(options));
}

const executedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (executedFile === fileURLToPath(import.meta.url)) {
  const started = await startKuikaDashboardServer();
  console.log(`FreeHighlander dashboard + FH-KUIKA module: ${started.url}`);
}
