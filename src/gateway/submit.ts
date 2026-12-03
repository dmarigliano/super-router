import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parseArgs } from "node:util";

// Both upload options are explicitly selected by the CLI caller. Match the gateway body limit.
function readSubmissionFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 * 1024)
      throw new Error("Expected a regular input file of at most 256 KiB");
    const data = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < data.length) {
      const n = readSync(fd, data, count, data.length - count, null);
      if (!n) break;
      count += n;
    }
    if (count !== stat.size) throw new Error("Input file changed while reading");
    return data.toString("utf8", 0, count);
  } finally {
    closeSync(fd);
  }
}

function namedInput(path: string, name: string): Record<string, string> {
  const inputs: unknown = JSON.parse(readSubmissionFile(path));
  if (
    !inputs ||
    typeof inputs !== "object" ||
    Array.isArray(inputs) ||
    !Object.hasOwn(inputs, name)
  )
    throw new Error("Requested input is missing");
  const selected: unknown = (inputs as Record<string, unknown>)[name];
  if (typeof selected !== "string") throw new Error("Requested input must be text");
  return { [name]: selected };
}

/** Submit under the same team identity and provider grants as an HTTP API caller. */
export async function submitToGateway(args: string[], signal: AbortSignal): Promise<string> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      model: { type: "string" },
      "max-output": { type: "string" },
      json: { type: "boolean" },
      agent: { type: "string" },
      "expect-file": { type: "string" },
      "read-input": { type: "string" },
      inputs: { type: "string" },
    },
  });
  const prompt = positionals.join(" ").trim();
  const inputName = values["read-input"];
  if (
    (inputName !== undefined || values.inputs !== undefined) &&
    (!inputName ||
      !values.inputs ||
      positionals.length ||
      values.model ||
      values.agent ||
      values["expect-file"] ||
      values["max-output"])
  )
    throw new Error("Use --read-input NAME with --inputs FILE for an exact input lookup");
  if (!prompt && !inputName)
    throw new Error("Usage: super-router submit [--model auto] [--max-output N] [--json] TASK");
  const address = process.env.SUPER_ROUTER_GATEWAY_URL,
    key = process.env.SUPER_ROUTER_TEAM_KEY;
  if (!address || !key) throw new Error("Set SUPER_ROUTER_GATEWAY_URL and SUPER_ROUTER_TEAM_KEY");
  const url = new URL(address);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  ) {
    throw new Error("A team gateway requires HTTPS or a loopback HTTP URL");
  }
  const maxTokens = values["max-output"] === undefined ? undefined : Number(values["max-output"]);
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1))
    throw new Error("Invalid output-token limit");
  const request =
    inputName && values.inputs
      ? {
          operation: "read-input",
          name: inputName,
          inputs: namedInput(values.inputs, inputName),
        }
      : {
          model: values.model ?? "auto",
          messages: [{ role: "user", content: prompt }],
          max_completion_tokens: maxTokens,
          super_router_agent: values.agent,
          ...(values["expect-file"]
            ? { super_router_expected_text: readSubmissionFile(values["expect-file"]) }
            : {}),
        };
  const endpoint = new URL(
    `${url.href.replace(/\/+$/, "")}/${inputName ? "tasks" : "chat/completions"}`,
  );
  const response = await fetch(endpoint, {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error(`Team gateway returned HTTP ${response.status}`);
  const completion = (await response.json()) as {
    output?: unknown;
    choices?: { message?: { content?: unknown } }[];
  };
  const output = inputName ? completion?.output : completion?.choices?.[0]?.message?.content;
  if (typeof output !== "string") throw new Error("Gateway response is missing the deliverable");
  return values.json ? JSON.stringify(completion, null, 2) : output;
}
