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
      if (slots.length !== 1 || slots[0].is_processing !== false || slots[0].n_ctx !== 16384)
        return null;
      const res = await this.request(base + "/v1/chat/completions", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(18000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "fast",
          temperature: 0,
          max_tokens: 160,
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
        .object({ choices: z.array(z.object({ message: z.object({ content: z.string().max(1000) }) })) })
        .parse(await res.json());
      const value = data.choices[0]?.message.content.trim();
      if (!value || (task === "title" && (value.length > 100 || /[\r\n]/.test(value)))) return null;
      return value;
    } catch {
      return null;
    }
  }
}
