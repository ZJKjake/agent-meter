import { AiToolId, ProviderSnapshot, TOOL_DEFINITIONS, UsageRepository } from '../../domain/usage';
import { decodeUsage } from './usageProtocol';

/** A workspace never attempts to read the desktop's authentication database. */
export class HostUsageRepository implements UsageRepository {
  public constructor(
    private readonly readDesktop: (tools?: readonly AiToolId[]) => PromiseLike<unknown>,
    private readonly workspace?: UsageRepository,
    private readonly workspaceLabel = 'Remote',
    private readonly timeoutMs = 20_000,
  ) {}

  public async getUsage(
    tools = TOOL_DEFINITIONS.map(definition => definition.id) as readonly AiToolId[],
    onResult?: (snapshot: ProviderSnapshot) => void,
  ): Promise<readonly ProviderSnapshot[]> {
    // Give independent checks their own deadlines. Only run the requested tool
    // in each worker, including when a single provider is retried over SSH.
    if (onResult && tools.length > 1) {
      const batches = await Promise.all(tools.map(async tool => {
        const batch = await this.getUsage([tool]);
        for (const snapshot of batch) { onResult(snapshot); }
        return batch;
      }));
      return batches.flat();
    }
    const local = tools.filter(t => !this.workspace || t === 'cursor');
    const remote = tools.filter(t => this.workspace && t !== 'cursor');
    const [desktop, workspace] = await Promise.all([
      local.length ? this.getDesktopUsage(local) : [],
      remote.length ? this.getWorkspaceUsage(remote) : [],
    ]);
    const selected = desktop.filter(s => local.includes(s.tool));
    if (!this.workspace) { return selected; }
    return [
      ...selected.map((snapshot): ProviderSnapshot => ({
        ...snapshot, location: 'local', locationLabel: 'This computer',
      })),
      ...workspace.filter(s => remote.includes(s.tool)).map((snapshot): ProviderSnapshot => ({
        ...snapshot, location: 'workspace', locationLabel: this.workspaceLabel,
      })),
    ];
  }

  private async getWorkspaceUsage(tools: readonly AiToolId[]): Promise<readonly ProviderSnapshot[]> {
    if (!this.workspace) { return []; }
    try {
      return await this.withTimeout(() => this.workspace!.getUsage(tools));
    } catch {
      return (['claude-code', 'codex'] as const).map((tool) => ({
        tool, state: 'unavailable', records: [],
        message: 'Remote usage is temporarily unavailable. AgentMeter will retry automatically.',
      }));
    }
  }

  private async getDesktopUsage(tools: readonly AiToolId[]): Promise<readonly ProviderSnapshot[]> {
    try {
      return decodeUsage(await this.withTimeout(() => this.readDesktop(tools)));
    } catch {
      return TOOL_DEFINITIONS.map(({ id }) => ({
        tool: id, state: 'unavailable', records: [],
        message: 'Connecting to this computer. AgentMeter will retry automatically.',
      }));
    }
  }

  private async withTimeout<T>(read: () => PromiseLike<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(read),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Usage connection timed out.')), this.timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
