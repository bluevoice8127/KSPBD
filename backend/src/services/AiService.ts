import { env } from '../config/env';

let OpenAI: typeof import('openai').default | null = null;

// Lazy-load OpenAI only when a key is available
async function getClient(): Promise<import('openai').default | null> {
  if (!env.openaiApiKey) return null;
  if (!OpenAI) {
    try {
      const mod = await import('openai');
      OpenAI = mod.default;
    } catch {
      return null;
    }
  }
  return new OpenAI!({ apiKey: env.openaiApiKey });
}

export interface IncidentSummaryInput {
  type: string;
  state: string;
  feederId: string | null;
  dtId: string | null;
  faultLat: number;
  faultLon: number;
  pincode: string | null;
  affectedHouseholds: number;
  affectedPoleCount: number;
  confidence: number;
  confidenceReasons: Array<{ factor: string; delta: number }>;
  topologySource: string;
  boundaryApproximate: boolean;
  createdAt: string;
  upstreamPoleId: string | null;
  downstreamPoleId: string | null;
  ward: string | null;
}

export interface AISummaryResult {
  summary: string;
  dispatchNote: string;
  source: 'llm' | 'template';
  costEstimateUsd: number;
}

/**
 * AiService: generates plain-language incident summaries and crew dispatch notes.
 *
 * This is the ONE AI-shaped feature in the system (see ARCHITECTURE.md for justification).
 * Localization itself is deterministic graph logic — the LLM only touches human-facing text.
 *
 * Graceful degradation: if OPENAI_API_KEY is absent or the call fails,
 * falls back to a deterministic template string with a clear "(AI unavailable)" label.
 *
 * Cost per call: ~600 prompt tokens + ~200 completion = ~$0.0012 at gpt-4o-mini rates.
 */
export class AiService {
  private static instance: AiService;

  static getInstance(): AiService {
    if (!AiService.instance) AiService.instance = new AiService();
    return AiService.instance;
  }

  async summarize(incident: IncidentSummaryInput): Promise<AISummaryResult> {
    const client = await getClient();
    if (!client) {
      return { ...this.templateFallback(incident), source: 'template', costEstimateUsd: 0 };
    }

    const prompt = this.buildPrompt(incident);
    try {
      const response = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        max_tokens: 300,
        temperature: 0.3,
        messages: [
          {
            role: 'system',
            content:
              'You are a concise, professional electricity grid operator assistant. ' +
              'Write brief, actionable summaries for field crew dispatch. ' +
              'Use simple language suitable for a 2am control room operator. ' +
              'Do not speculate beyond the data provided.',
          },
          { role: 'user', content: prompt },
        ],
      });

      const text = response.choices[0]?.message?.content?.trim() ?? '';
      const [summary, ...rest] = text.split('\n\nDISPATCH:');
      const dispatchNote = rest.join('').trim() || this.templateDispatch(incident);

      // Estimate cost: input_tokens * $0.000150/1k + output_tokens * $0.000600/1k
      const inputTokens = response.usage?.prompt_tokens ?? 600;
      const outputTokens = response.usage?.completion_tokens ?? 200;
      const costEstimateUsd = (inputTokens * 0.00015 + outputTokens * 0.0006) / 1000;

      return { summary: summary.trim(), dispatchNote, source: 'llm', costEstimateUsd };
    } catch (err) {
      console.error('[ai] OpenAI call failed, using template fallback:', (err as Error).message);
      return { ...this.templateFallback(incident), source: 'template', costEstimateUsd: 0 };
    }
  }

  private buildPrompt(i: IncidentSummaryInput): string {
    const typeLabel = { span: 'Wire span fault', dt: 'Distribution transformer fault', feeder: 'Feeder line fault' }[i.type] ?? i.type;
    const approxNote = i.boundaryApproximate ? ' (boundary location is approximate — no sensor at exact fault point)' : '';
    const confNote = i.confidenceReasons.map((r) => r.factor.replace(/_/g, ' ')).join(', ') || 'good sensor coverage';
    const wardNote = i.ward ? ` in ${i.ward}` : '';
    const pincodeNote = i.pincode ? `, PIN ${i.pincode}` : '';

    return `Incident type: ${typeLabel}
Location: ${i.faultLat.toFixed(5)}, ${i.faultLon.toFixed(5)}${wardNote}${pincodeNote}${approxNote}
Affected: ${i.affectedHouseholds} households, ${i.affectedPoleCount} poles
Upstream pole (live side): ${i.upstreamPoleId ?? 'N/A'}
Downstream pole (dark side): ${i.downstreamPoleId ?? 'N/A'}
Confidence: ${Math.round(i.confidence * 100)}% — factors: ${confNote}
Topology: ${i.topologySource}
Reported at: ${i.createdAt}

Write a 2-sentence plain-language summary for the control room operator. Then on a new line starting with "DISPATCH:", write a 1-sentence field crew dispatch note with the GPS coordinates and any caution notes.`;
  }

  private templateFallback(i: IncidentSummaryInput): { summary: string; dispatchNote: string } {
    const typeLabel =
      { span: 'Wire span fault', dt: 'Transformer fault', feeder: 'Feeder fault' }[i.type] ??
      'Fault';
    const approx = i.boundaryApproximate ? ' (approximate location — no sensor at exact fault point)' : '';
    const conf = Math.round(i.confidence * 100);

    const summary =
      `${typeLabel} detected affecting ${i.affectedHouseholds} households and ${i.affectedPoleCount} poles${
        i.pincode ? ` in PIN ${i.pincode}` : ''
      }. Confidence: ${conf}%${approx}.`;

    const dispatchNote = this.templateDispatch(i);
    return { summary, dispatchNote };
  }

  private templateDispatch(i: IncidentSummaryInput): string {
    return `Proceed to GPS ${i.faultLat.toFixed(5)}, ${i.faultLon.toFixed(5)}${
      i.upstreamPoleId ? ` — last live pole: ${i.upstreamPoleId}` : ''
    }${i.downstreamPoleId ? `, first dark pole: ${i.downstreamPoleId}` : ''}. ${
      i.boundaryApproximate ? 'Inspect the full span — boundary is approximate.' : 'Fault is on the span between these poles.'
    }`;
  }
}
