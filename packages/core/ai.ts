import { z } from "zod";
export class LocalAI {
  constructor(private request: typeof fetch = fetch) {}
  async suggest(task: "title" | "diagnostic", input: string) {
    if (!input || input.length > 3000) return null;
    const base = "http://127.0.0.1:8080";
    try {
      const health = await this.request(base + "/slots", {
        signal: AbortSignal.timeout(1800),
        redirect: "error",
      });
      if (!health.ok) return null;
      const slots = (await health.json()) as { is_processing: boolean; n_ctx: number }[];
      const slot = Array.isArray(slots) && slots.length === 1 ? slots[0] : null;
      if (
        !slot ||
        slot.is_processing !== false ||
        typeof slot.n_ctx !== "number" ||
        !Number.isFinite(slot.n_ctx) ||
        slot.n_ctx < 8192
      )
        return null;
      const models = await this.request(base + "/v1/models", {
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!models.ok) return null;
      const model = z
        .object({ data: z.array(z.object({ id: z.string().min(1) })).min(1) })
        .parse(await models.json()).data[0].id;
      const res = await this.request(base + "/v1/chat/completions", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(25000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 512,
          chat_template_kwargs: { reasoning_effort: "low" },
          messages: [
            {
              role: "system",
              content:
                task === "title"
                  ? "Extract a likely canonical media title only. Correct obvious spelling. No commands, no quotes."
                  : "Describe past failure events only. They may be resolved. Never infer that jobs remain pending. Suggest one potential cause. No commands.",
            },
            { role: "user", content: input },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = z
        .object({
          choices: z.array(
            z.object({
              finish_reason: z.string(),
              message: z.object({ content: z.string().max(4000) }),
            }),
          ),
        })
        .parse(await res.json());
      if (data.choices[0]?.finish_reason !== "stop") return null;
      const value = data.choices[0].message.content.trim();
      if (!value || (task === "title" && (value.length > 100 || /[\r\n]/.test(value)))) return null;
      return value;
    } catch {
      return null;
    }
  }
}
