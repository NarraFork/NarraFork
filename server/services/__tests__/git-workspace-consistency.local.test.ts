/**
 * The shared git.workspace cases against the in-process service. The same cases run
 * against the real local executor in git-workspace-consistency.executor.integration.ts.
 */
import { gitService } from "../git-service";
import { describeGitWorkspaceConsistency } from "./git-workspace-consistency.cases";

describeGitWorkspaceConsistency("in-process", async () => gitService);
