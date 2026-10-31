/**
 * mock-pro-rpc.mjs — preload for the smoke test (`node --import`): answers the
 * pro_search RPC locally, so the test needs no member key and never touches the
 * database. Every other request goes out unchanged.
 *
 * By what p_query contains:
 *   "partial" → 7 rows flagged incomplete_results (the search hit its time limit)
 *   "empty"   → HTTP 422 search_incomplete (hit it before finding any row)
 *   otherwise → 5 rows, search finished
 */
const realFetch = globalThis.fetch;

function rows(count, incomplete) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    repo_full_name: `example-org/sample-skill-${i + 1}`,
    repo_name: `sample-skill-${i + 1}`,
    stars: 5000 - i * 300,
    category: "claude-skill",
    security_grade: "safe",
    quality_score: 80,
    repo_url: `https://github.com/example-org/sample-skill-${i + 1}`,
    description: "Stub row from the smoke test.",
    incomplete_results: incomplete,
  }));
}

const reply = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (url, init) => {
  if (!String(url).includes("/rest/v1/rpc/pro_search")) return realFetch(url, init);
  const query = JSON.parse(init?.body || "{}").p_query || "";
  if (query.includes("empty"))
    return reply(422, {
      code: "PT422",
      message: "search_incomplete",
      details: "The search reached its time limit before it found a match for this page.",
      hint: "Pick a category or grade, or remove the quotes, so the search can finish.",
    });
  const partial = query.includes("partial");
  return reply(200, rows(partial ? 7 : 5, partial));
};
