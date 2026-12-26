import { describe, expect, it, vi } from 'vitest';
import { getWebviewContent } from '../src/presentation/sidebar/webviewContent';
import type { DashboardModel, UsageQuotaModel } from '../src/domain/usage';
import type * as vscode from 'vscode';

const WEBVIEW = {
  cspSource: 'vscode-webview://agentmeter',
} as vscode.Webview;

function quota(overrides: Partial<UsageQuotaModel>): UsageQuotaModel {
  return {
    id: 'codex:primary',
    used: 7,
    limit: 100,
    remaining: 93,
    unit: 'percent',
    scopeLabel: null,
    periodLabel: '1-week window',
    isHeadline: false,
    isStale: false,
    resetAt: '2026-09-12T06:39:05.000Z',
    updatedAt: '2026-09-05T06:39:05.000Z',
    usedPercentage: 7,
    remainingPercentage: 93,
    status: 'healthy',
    ...overrides,
  };
}

interface RenderedSidebar {
  readonly markup: string;
  readonly overview: string;
  readonly meta: string;
  update(dashboard: DashboardModel): void;
  /** Widths the script applied to each bar, in the order it found them. */
  readonly barWidths: readonly string[];
}

/**
 * Executes the webview's browser script against a minimal DOM so the rendered
 * card markup can be asserted, not just the template around it.
 *
 * The stub's `querySelectorAll` scans the markup for bars rather than parsing
 * it, which is enough to prove the script reads each bar's value and writes a
 * width. Widths cannot be asserted on the markup itself: the page's CSP
 * discards style attributes, so they are applied through the CSSOM.
 */
function renderSidebar(dashboard: DashboardModel): RenderedSidebar {
  const html = getWebviewContent(WEBVIEW, dashboard, 'logo.png');
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (!script) {
    throw new Error('The webview did not include an executable script.');
  }

  const bars: { style: { width: string } }[] = [];
  let onMessage: ((event: { data: unknown }) => void) | undefined;
  const createElement = () => ({
    textContent: '',
    innerHTML: '',
    disabled: false,
    classList: { toggle: () => undefined },
    setAttribute: () => undefined,
    addEventListener: () => undefined,
    querySelectorAll(): readonly unknown[] {
      const found = [...this.innerHTML.matchAll(/data-remaining="(\d+)"/g)];
      return found.map(([, remaining]) => {
        const bar = {
          style: { width: '' },
          getAttribute: () => remaining,
        };
        bars.push(bar);
        return bar;
      });
    },
  });
  const elements = new Map(
    ['cards', 'overview-value', 'overview-meta', 'refresh-button', 'configure-providers']
      .map((id) => [id, createElement()] as const),
  );
  elements.set('dashboard-data', {
    ...createElement(),
    textContent: JSON.stringify(dashboard),
  });

  new Function(
    'acquireVsCodeApi',
    'document',
    'window',
    script,
  )(
    () => ({ postMessage: () => undefined }),
    { getElementById: (id: string) => elements.get(id) ?? null },
    { addEventListener: (_name: string, listener: typeof onMessage) => { onMessage = listener; } },
  );

  return {
    get markup() { return elements.get('cards')?.innerHTML ?? ''; },
    get overview() { return elements.get('overview-value')?.textContent ?? ''; },
    get meta() { return elements.get('overview-meta')?.textContent ?? ''; },
    update: (next) => onMessage?.({ data: { type: 'dashboardUpdated', dashboard: next } }),
    barWidths: bars.map((bar) => bar.style.width),
  };
}

function renderCards(dashboard: DashboardModel): string {
  return renderSidebar(dashboard).markup;
}

describe('AgentMeter sidebar HTML', () => {
  it('does not ask for setup again while automatically connected Claude waits for usage', () => {
    const markup = renderCards({ generatedAt: '', cards: [{
      tool: 'claude-code', name: 'Claude Code', description: 'Test', quotas: [], updatedAt: null,
      status: 'unknown', providerState: 'waiting', message: 'Waiting for the next status update.',
      sourceLabel: 'Waiting for usage',
    }] });
    expect(markup).toContain('Waiting for usage');
    expect(markup).toContain('Waiting for the next status update.');
    expect(markup).not.toContain('provider-action');
  });

  it('shows usage without the redundant provider status section', () => {
    const html = getWebviewContent(WEBVIEW, { cards: [], generatedAt: '' }, 'logo.png');
    expect(html).toContain('id="cards"');
    expect(html).not.toContain('Provider status');
    expect(html).not.toContain('id="overview-label"');
  });

  it('keeps historical quota visible without counting it as connected and recovers in the same page', () => {
    const connected: DashboardModel = {
      generatedAt: '2026-09-10T00:00:00.000Z',
      cards: [{
        tool: 'codex', name: 'Codex', description: 'Test', quotas: [quota({})],
        updatedAt: '2026-09-10T00:00:00.000Z', status: 'healthy',
        providerState: 'available', sourceLabel: 'SSH account', message: null,
      }],
    };
    const sidebar = renderSidebar(connected);
    sidebar.update({ ...connected, cards: [{ ...connected.cards[0],
      isPreviousReading: true, providerState: 'stale',
      message: 'Last known usage. Reconnecting.',
    }] });
    expect(sidebar.markup).toContain('93');
    expect(sidebar.markup).toContain('Last known');
    expect(sidebar.markup).not.toContain('provider-action');
    sidebar.update(connected);
    expect(sidebar.markup).not.toContain('Last known');
  });
  it('serializes remaining usage safely and includes onboarding actions', () => {
    const dashboard: DashboardModel = {
      generatedAt: '2026-08-21T16:00:00.000Z',
      cards: [
        {
          tool: 'cursor',
          name: 'Cursor',
          description: 'AI-first code editor',
          providerState: 'available',
          message: '</script><script>unsafe()</script>',
          sourceLabel: 'Cursor API',
          updatedAt: '2026-08-21T16:00:00.000Z',
          status: 'healthy',
          quotas: [
            quota({
              id: 'cursor:primary',
              used: 19,
              remaining: 81,
              scopeLabel: 'Other Models pool',
              periodLabel: 'Billing cycle',
              isHeadline: true,
              resetAt: null,
              usedPercentage: 19,
              remainingPercentage: 81,
            }),
          ],
        },
      ],
    };

    const html = getWebviewContent(
      WEBVIEW,
      dashboard,
      'vscode-webview://agentmeter/media/icon.png',
    );

    expect(html).toContain('provider-action');
    expect(html).toContain('Remaining quotas');
    expect(html).toContain('class="metric-value"');
    expect(html).toContain('class="provider-mark ');
    expect(html).toContain('class="brand-logo"');
    expect(html).toContain('img-src vscode-webview://agentmeter');
    expect(html).toContain('remainingPercentage');
    expect(html).toContain('Cursor API');
    expect(html).not.toContain('% used');
    expect(html).not.toContain('</script><script>unsafe()</script>');

    const executableScripts = Array.from(
      html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g),
      (match) => match[1],
    );
    expect(executableScripts).toHaveLength(1);
    expect(() => new Function(executableScripts[0])).not.toThrow();
  });

  it('shows a deliberate loading state before the first provider snapshot', () => {
    const html = getWebviewContent(
      WEBVIEW,
      {
        generatedAt: '',
        cards: [],
      },
      'vscode-webview://agentmeter/media/icon.png',
    );

    expect(renderCards({ cards: [], generatedAt: '' })).toContain('skeleton-card');
    expect(html).toContain('renderSkeletons');
    expect(html).not.toContain('No usage data available yet.');
  });

  function codexCard(sparkRemaining: number) {
    return {
      generatedAt: '2026-09-05T06:39:05.000Z',
      cards: [
        {
          tool: 'codex' as const,
          name: 'Codex',
          description: 'OpenAI coding agent',
          providerState: 'available' as const,
          message: null,
          sourceLabel: 'Local collector',
          updatedAt: '2026-09-05T06:39:05.000Z',
          status: 'healthy' as const,
          quotas: [
            quota({ id: 'codex:primary', isHeadline: true }),
            quota({
              id: 'codex_bengalfox:primary',
              scopeLabel: 'GPT-5.3-Codex-Spark',
              periodLabel: '5-hour window',
              remainingPercentage: 100,
            }),
            quota({
              id: 'codex_bengalfox:secondary',
              scopeLabel: 'GPT-5.3-Codex-Spark',
              periodLabel: '1-week window',
              remainingPercentage: sparkRemaining,
              status: sparkRemaining <= 20 ? ('attention' as const) : ('healthy' as const),
            }),
          ],
        },
      ],
    };
  }

  it('gives every supplied pool its own labeled bar', () => {
    const markup = renderCards({
      generatedAt: '2026-09-05T06:39:05.000Z',
      cards: [
        {
          tool: 'cursor',
          name: 'Cursor',
          description: 'AI-first code editor',
          providerState: 'available',
          message: null,
          sourceLabel: 'Cursor API',
          updatedAt: '2026-09-05T06:39:05.000Z',
          status: 'healthy',
          quotas: [
            quota({
              id: 'cursor:primary',
              scopeLabel: 'Other Models pool',
              periodLabel: 'Billing cycle',
              isHeadline: true,
              remainingPercentage: 81,
            }),
            quota({
              id: 'cursor:cursor-models',
              scopeLabel: 'Cursor Models pool',
              periodLabel: 'Billing cycle',
              remainingPercentage: 99,
            }),
            quota({
              id: 'cursor:overall',
              scopeLabel: 'Included plan usage',
              periodLabel: 'Billing cycle',
              remainingPercentage: 96,
            }),
          ],
        },
      ],
    });

    expect(markup).toContain('Other Models pool · Billing cycle');
    expect(markup).toContain('Cursor Models pool · Billing cycle');
    expect(markup).toContain('Included plan usage · Billing cycle');
    expect(markup.match(/class="progress-track"/g)).toHaveLength(3);
    expect(markup).toContain('data-remaining="81"');
    expect(markup).toContain('data-remaining="99"');
    // The note block is styled like a call-out, so a working provider must
    // not carry one. The footer already names where the numbers came from.
    expect(markup).not.toContain('provider-note');
    expect(markup.match(/81%/g)).toHaveLength(1);
    expect(markup).toContain('Cursor API');
    // Cursor bills every pool on one cycle, so one countdown covers the card.
    expect(markup.match(/title="Resets /g)).toHaveLength(1);
  });

  it('keeps a countdown on each row when windows reset at different times', () => {
    const markup = renderCards({
      generatedAt: '2026-09-05T06:39:05.000Z',
      cards: [
        {
          tool: 'codex',
          name: 'Codex',
          description: 'OpenAI coding agent',
          providerState: 'available',
          message: null,
          sourceLabel: 'Local collector',
          updatedAt: '2026-09-05T06:39:05.000Z',
          status: 'healthy',
          quotas: [
            quota({
              id: 'codex:primary',
              periodLabel: '5-hour window',
              isHeadline: true,
              resetAt: '2026-09-05T11:00:00.000Z',
            }),
            quota({
              id: 'codex:secondary',
              periodLabel: '1-week window',
              resetAt: '2026-09-12T06:39:05.000Z',
            }),
          ],
        },
      ],
    });

    expect(markup.match(/title="Resets /g)).toHaveLength(2);
  });

  it('draws each provider its own brand mark', () => {
    const markup = renderCards({
      generatedAt: '2026-09-05T06:39:05.000Z',
      cards: (['cursor', 'claude-code', 'codex'] as const).map((tool) => ({
        tool,
        name: tool,
        description: 'Test provider',
        providerState: 'available' as const,
        message: null,
        sourceLabel: 'Local collector',
        updatedAt: '2026-09-05T06:39:05.000Z',
        status: 'healthy' as const,
        quotas: [quota({ isHeadline: true })],
      })),
    });

    const marks = markup.match(/<span class="provider-mark [a-z-]+" aria-hidden="true"><svg/g);

    expect(marks).toHaveLength(3);
    // Distinct artwork per provider rather than one shape recolored.
    expect(new Set(markup.match(/viewBox="[^"]+"/g)).size).toBeGreaterThan(1);
  });

  it('groups several windows of one pool under a single heading', () => {
    const markup = renderCards(codexCard(12));

    expect(markup).toContain('<div class="quota-scope">GPT-5.3-Codex-Spark</div>');
    expect(markup.match(/class="quota-scope"/g)).toHaveLength(1);
    expect(markup.match(/>1-week window</g)).toHaveLength(2);
    expect(markup.match(/aria-label="Codex [^"]*1-week window remaining quota"/g)).toHaveLength(2);
    expect(markup).toContain('12% left');
  });

  it('draws the bar track in a neutral color so the filled share is legible', () => {
    const html = getWebviewContent(WEBVIEW, codexCard(100), 'logo.png');
    const track = /\.progress-track \{([^}]+)\}/.exec(html)?.[1] ?? '';

    // progressBar-background is VS Code's blue fill token; using it as the
    // track made every bar read as solid blue regardless of the percentage.
    expect(track).not.toContain('progressBar-background');
    expect(track).toContain('color-mix');
  });

  it('carries no style attribute the page CSP would discard', () => {
    const html = getWebviewContent(WEBVIEW, codexCard(63), 'logo.png');

    // style-src names a nonce and omits 'unsafe-inline', so a style attribute
    // in markup is dropped. A progress bar written that way lost its width
    // and stretched to fill its track, showing every quota as full.
    expect(html).toContain("style-src");
    expect(html).not.toContain("'unsafe-inline'");
    expect(html).not.toMatch(/<[^>]+\sstyle="/);
  });

  it('starts the bar empty so an unapplied width cannot read as a full quota', () => {
    const html = getWebviewContent(WEBVIEW, codexCard(63), 'logo.png');
    const bar = /\.progress-bar \{([^}]+)\}/.exec(html)?.[1] ?? '';

    expect(bar).toMatch(/width:\s*0/);
  });

  it('applies each bar width through the CSSOM after rendering cards', () => {
    const { markup, barWidths } = renderSidebar(codexCard(63));
    const declared = [...markup.matchAll(/data-remaining="(\d+)"/g)].map(
      ([, remaining]) => `${remaining}%`,
    );

    expect(declared).toContain('63%');
    // Every bar the markup declares is given a width, so none is left at the
    // stylesheet's empty default and none stretches to fill its track.
    expect(barWidths).toEqual(declared);
  });

  it('shows time left in the window and keeps the exact reset on hover', () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-09-05T06:39:05Z').getTime());
    try {
      const markup = renderCards(codexCard(100));
      expect(markup).toMatch(/title="Resets [A-Z][a-z]{2} \d+, [^"]+">Resets in 7d</);
    } finally { clock.mockRestore(); }
  });

  it('does not add a pool heading when a provider reports a single pool', () => {
    const markup = renderCards({
      generatedAt: '2026-09-05T06:39:05.000Z',
      cards: [
        {
          tool: 'claude-code',
          name: 'Claude Code',
          description: 'Agentic coding in your terminal',
          providerState: 'available',
          message: null,
          sourceLabel: 'Local collector',
          updatedAt: '2026-09-05T06:39:05.000Z',
          status: 'healthy',
          quotas: [
            quota({
              id: 'claude-code:five-hour',
              periodLabel: '5-hour window',
              isHeadline: true,
            }),
            quota({ id: 'claude-code:seven-day', periodLabel: '7-day window' }),
          ],
        },
      ],
    });

    expect(markup).not.toContain('quota-scope');
    expect(markup).toContain('7-day window');
  });

  it('marks a window that reset after its value was read', () => {
    const markup = renderCards({
      generatedAt: '2026-09-05T06:39:05.000Z',
      cards: [
        {
          tool: 'claude-code',
          name: 'Claude Code',
          description: 'Agentic coding in your terminal',
          providerState: 'available',
          message: null,
          sourceLabel: 'Local collector',
          updatedAt: '2026-09-05T06:39:05.000Z',
          status: 'healthy',
          quotas: [
            quota({
              id: 'claude-code:seven-day',
              periodLabel: '7-day window',
              isHeadline: true,
            }),
            quota({
              id: 'claude-code:five-hour',
              periodLabel: '5-hour window',
              isStale: true,
            }),
          ],
        },
      ],
    });

    // The value stays readable; only the badge says it no longer describes
    // the window that is running now.
    expect(markup.match(/class="quota-stale"/g)).toHaveLength(1);
    expect(markup).toContain('5-hour window<span class="quota-stale"');
  });
});

it('renders one setup action for the active provider without a host selector', () => {
  const dashboard: DashboardModel = {
    generatedAt: '2026-09-09T12:00:00Z',
    cards: [{
      tool: 'claude-code', name: 'Claude Code', description: 'Anthropic coding agent',
      location: 'workspace', locationLabel: 'SSH',
      quotas: [], updatedAt: null, status: 'unknown', providerState: 'setup-required',
      message: 'Connect this provider.', sourceLabel: 'Setup required',
    }],
  };
  const { markup } = renderSidebar(dashboard);
  expect(markup.match(/data-provider="claude-code"/g)).toHaveLength(1);
  expect(markup).not.toContain('data-location=');
});

it('shows a single action and explanation with no duplicate usage in compact mode', () => {
  const card = {
    tool: 'claude-code' as const, name:'Claude Code', description:'Test',
    quotas:[], updatedAt:null, checkedAt: new Date().toISOString(), message:'Open Claude Code.',
    providerState:'stale' as const, status:'unknown' as const, sourceLabel:'Stale',
  };
  const markup = renderCards({compact:true,generatedAt:card.checkedAt,cards:[card]});
  expect(markup.match(/Open Claude Code\./g)).toHaveLength(1);
  expect(markup.match(/data-provider="claude-code"/g)).toHaveLength(1);
  expect(markup).toContain('Checked just now');
  const active = renderCards({compact:true,generatedAt:card.checkedAt,cards:[
    {...card, providerState:'available', quotas:[quota({remainingPercentage:0.4, isHeadline:true})]},
  ]});
  expect(active.match(/&lt;1%/g)).toHaveLength(1);
  expect(active).toContain('data-remaining="0.4"');
});
