// Tells the runtime's cache that projects changed, so an admin's edit is picked up on the next tick instead of after the
// TTL (in-process only; other replicas converge by TTL, D7). Wraps every mutation; reads pass through.

import type { ProjectStore } from "../domain/ports.js";

export class NotifyingProjectStore implements ProjectStore {
  constructor(
    private readonly inner: ProjectStore,
    private readonly onWrite: () => void,
  ) {}

  private async written<T>(run: Promise<T>): Promise<T> {
    try {
      return await run;
    } finally {
      this.onWrite(); // even a failed write may have committed before the error surfaced
    }
  }

  createProject: ProjectStore["createProject"] = (i) => this.written(this.inner.createProject(i));
  updateProject: ProjectStore["updateProject"] = (t, p, patch) => this.written(this.inner.updateProject(t, p, patch));
  addSource: ProjectStore["addSource"] = (t, p, s) => this.written(this.inner.addSource(t, p, s));
  updateSource: ProjectStore["updateSource"] = (t, p, s, patch) => this.written(this.inner.updateSource(t, p, s, patch));
  removeSource: ProjectStore["removeSource"] = (t, p, s) => this.written(this.inner.removeSource(t, p, s));
  deleteProject: ProjectStore["deleteProject"] = (t, p) => this.written(this.inner.deleteProject(t, p));
  getProject: ProjectStore["getProject"] = (t, p) => this.inner.getProject(t, p);
  listProjects: ProjectStore["listProjects"] = (t) => this.inner.listProjects(t);
  listContainerKeys: ProjectStore["listContainerKeys"] = (t, s) => this.inner.listContainerKeys(t, s);
  counts: ProjectStore["counts"] = (t) => this.inner.counts(t);
  getSourceSecret: ProjectStore["getSourceSecret"] = (t, s) => this.inner.getSourceSecret(t, s);
  sourceIdsWithSecret: ProjectStore["sourceIdsWithSecret"] = (t) => this.inner.sourceIdsWithSecret(t);
}
