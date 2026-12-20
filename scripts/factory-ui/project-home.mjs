import { projectNames } from './project-settings.mjs';
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { ProjectAutomateMe } from './project-automate-me.mjs';
import {
  ProjectInvestigations,
  investigationFocuses,
  investigationPrompts,
  projectDefaultBranch,
} from './project-investigations.mjs';
import { projectHomeStats } from './project-home-stats.mjs';
import { projectWorkHistory } from './project-work-intervals.mjs';
import { flowBranches } from './flow-branches.mjs';
import { flowTarget } from './flow-observer.mjs';
import { createFolderSettingsSnapshot } from './issue-folder-settings.mjs';
import { requireThat, writeJson } from './common.mjs';

export class ProjectHome {
  constructor(service, flows, { now = Date.now, timeZone, ...options } = {}) {
    this.service = service;
    this.workHistory = projectWorkHistory(service.root, flows);
    this.now = now;
    this.timeZone = timeZone;
    this.readOnly = options.readOnly === true;
    this.investigations = new ProjectInvestigations(service, flows, {
      ...options.investigations,
      readOnly: this.readOnly,
    });
    this.automateMe = new ProjectAutomateMe(service, { ...options.automateMe, readOnly: this.readOnly });
    const path = join(service.root, '.issues/factory-ui/project-home/history.json');
    if (!this.readOnly) {
      mkdirSync(join(path, '..'), { recursive: true });
      if (!existsSync(path)) writeJson(path, { since: new Date().toISOString() });
    }
    this.historySince = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).since : null;
    this.view = this.view.bind(this);
    this.action = this.action.bind(this);
    this.close = this.close.bind(this);
  }
  get activeCount() {
    return this.investigations.activeCount + (this.automateMe.activeCount ?? 0);
  }
  async view() {
    const folderSnapshot = createFolderSettingsSnapshot(this.service.root);
    const { values, errors } = folderSnapshot.resolve(this.service.root, null);
    const branches = await flowBranches(this.service.root);
    const defaultBranch = projectDefaultBranch(branches, values.branch, flowTarget(this.service.root).remote);
    let defaultFolder = null;
    let folderError = null;
    try {
      defaultFolder = folderSnapshot.defaultFolder().name;
    } catch (error) {
      folderError = error.message;
    }
    return {
      storeStatus: this.service.storeStatus,
      project: { name: projectNames(this.service.root).project, path: this.service.root },
      activeCount: this.activeCount,
      stats: projectHomeStats(this.service.root, this.now(), this.historySince, {
        workHistory: this.workHistory,
        timeZone: this.timeZone,
      }),
      branches,
      defaultBranch: defaultBranch?.ref || null,
      configuredBranch: values.branch,
      settingsErrors: errors,
      folders: folderSnapshot.folders
        .filter((folder) => folder.id && !folder.duplicate)
        .map(({ id, name }) => ({ id, name })),
      defaultFolder,
      folderError,
      focuses: investigationFocuses,
      prompts: investigationPrompts,
      investigations: this.investigations.view(folderSnapshot),
      automateMe: this.automateMe.view(),
    };
  }
  async action(input) {
    requireThat(!this.readOnly, 'This preview is read-only. Open the live project to start an operation.');
    this.service.ownServer();
    return String(input.action).startsWith('automate-')
      ? this.automateMe.action(input)
      : this.investigations.action(input);
  }
  close() {
    this.investigations.close();
    this.automateMe.close();
  }
}
