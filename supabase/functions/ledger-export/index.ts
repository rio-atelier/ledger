// ============================================================
// ledger-export — スペースへの逆輸入用の一時的な全件読み出し口
// 専用トークン（WIDGET_TOKEN）が一致した時だけ、取引と設定を
// 全部 JSON で返す。読み取り専用。移行が終わったら撤去する。
// ============================================================

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "x-widget-token, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const USER_ID = "77bfe0c5-38f1-4a31-a873-fb02840b100e";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  const expected = Deno.env.get("WIDGET_TOKEN");
  const token = req.headers.get("x-widget-token") || new URL(req.url).searchParams.get("t");
  if (!expected || !token || token !== expected) return json({ error: "unauthorized" }, 401);

  const url = Deno.env.get("SUPABASE_URL")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const headers = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` };

  const txRes = await fetch(
    `${url}/rest/v1/transactions?user_id=eq.${USER_ID}&select=id,date,kind,amount,category,payment,memo,created_at&order=date.asc,created_at.asc`,
    { headers },
  );
  if (!txRes.ok) return json({ error: "tx read failed" }, 502);
  const transactions = await txRes.json();

  const stRes = await fetch(
    `${url}/rest/v1/settings?user_id=eq.${USER_ID}&select=key,value`,
    { headers },
  );
  const settings: Record<string, unknown> = {};
  if (stRes.ok) {
    const rows = (await stRes.json()) as { key: string; value: unknown }[];
    rows.forEach((r) => (settings[r.key] = r.value));
  }

  return json({ transactions, settings, exportedAt: new Date().toISOString() });
});
