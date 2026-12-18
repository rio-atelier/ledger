// ============================================================
// widget-summary — Scriptable ウィジェット用の要約読み取り口
//
// GET で、専用トークン（Secret: WIDGET_TOKEN を x-widget-token
// ヘッダーで送る）が一致した時だけ、その月の収支・予算・
// 貯蓄（目安）・今日の支出を JSON で返す。書き込みは一切しない。
// 対象ユーザーは家計簿の持ち主1人だけ（user_id 固定）。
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
  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json",
  };

  const txRes = await fetch(
    `${url}/rest/v1/transactions?user_id=eq.${USER_ID}&select=date,amount,kind`,
    { headers },
  );
  if (!txRes.ok) {
    const detail = await txRes.text().catch(() => "");
    return json({ error: "db read failed", status: txRes.status, detail: detail.slice(0, 300), hasServiceKey: !!serviceKey, serviceKeyPrefix: serviceKey ? serviceKey.slice(0, 12) : null, urlHost: url }, 502);
  }
  const tx = (await txRes.json()) as { date: string; amount: number; kind: string }[];

  const stRes = await fetch(
    `${url}/rest/v1/settings?user_id=eq.${USER_ID}&key=in.(budget,savings)&select=key,value`,
    { headers },
  );
  const kv: Record<string, unknown> = {};
  if (stRes.ok) {
    const rows = (await stRes.json()) as { key: string; value: unknown }[];
    rows.forEach((r) => (kv[r.key] = r.value));
  }

  const jst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const ym = jst.toISOString().slice(0, 7);
  const today = jst.toISOString().slice(0, 10);

  let income = 0, expense = 0, todayExpense = 0, delta = 0;
  const sv = kv.savings as { base: number; baseDate: string } | null;
  for (const t of tx) {
    if (t.date.startsWith(ym)) {
      if (t.kind === "income") income += t.amount; else expense += t.amount;
    }
    if (t.date === today && t.kind === "expense") todayExpense += t.amount;
    if (sv && t.date > sv.baseDate) delta += t.kind === "income" ? t.amount : -t.amount;
  }

  return json({
    month: ym,
    today,
    income,
    expense,
    budget: typeof kv.budget === "number" ? kv.budget : null,
    savings: sv ? sv.base + delta : null,
    todayExpense,
    updatedAt: new Date().toISOString(),
  });
});
