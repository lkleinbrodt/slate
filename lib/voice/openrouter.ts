// One structured-output chat call through OpenRouter, for Slate's own LLM steps (turning a
// voice call's transcript into a plan). The key is Landon's, kept in the Keychain; it's
// passed in, never stored here.

export const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";

const TIMEOUT_MS = 90_000;

/** Why a call failed. "network" and "timeout" never reached an answer, so they're worth retrying. */
export type OpenRouterFailure = "network" | "timeout" | "http" | "bad_reply";

export class OpenRouterError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly kind: OpenRouterFailure = status === undefined ? "bad_reply" : "http"
  ) {
    super(message);
    this.name = "OpenRouterError";
  }

  /** No answer came back at all: worth trying again. */
  get retryable() {
    return this.kind === "network" || this.kind === "timeout";
  }
}

export interface JSONCall {
  apiKey: string;
  model: string;
  system: string;
  user: string;
  /** A JSON schema the reply must match (strict: every property required, no extras). */
  schema: object;
  schemaName: string;
  fetchImpl?: typeof fetch;
}

export interface JSONReply {
  data: unknown;
  /** What OpenRouter charged for the call, in dollars, when it says. */
  costUsd: number | null;
  model: string | null;
}

export async function chatJSON({ apiKey, model, system, user, schema, schemaName, fetchImpl = fetch }: JSONCall): Promise<JSONReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "Slate",
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        response_format: { type: "json_schema", json_schema: { name: schemaName, strict: true, schema } },
        // Only route to providers that honour the schema. That also means every parameter
        // sent must be supported, so no temperature: Claude Sonnet 5.5's providers on
        // OpenRouter don't take one, and asking for it left no provider at all.
        provider: { require_parameters: true },
        usage: { include: true },
      }),
      signal: controller.signal,
    });
  } catch (e) {
    if (controller.signal.aborted) {
      throw new OpenRouterError(`OpenRouter didn't answer within ${TIMEOUT_MS / 1000} seconds.`, undefined, "timeout");
    }
    // iOS's reason, e.g. "Network request failed" or "The network connection was lost."
    const reason = e instanceof Error && e.message ? ` (${e.message})` : "";
    throw new OpenRouterError(`Lost the connection to OpenRouter${reason}.`, undefined, "network");
  } finally {
    clearTimeout(timer);
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new OpenRouterError(body?.error?.message ?? `OpenRouter answered ${response.status}`, response.status);
  }
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== "string") {
    throw new OpenRouterError("OpenRouter's reply had no content.");
  }
  try {
    return {
      data: JSON.parse(content),
      costUsd: typeof body?.usage?.cost === "number" ? body.usage.cost : null,
      model: typeof body?.model === "string" ? body.model : null,
    };
  } catch {
    throw new OpenRouterError("OpenRouter's reply wasn't valid JSON.");
  }
}
