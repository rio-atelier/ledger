//TriggerGitHubEdgeFunctionsdeploy
// ============================================================
// ai-parse — 家計簿アプリの AI 入力読み取り用 Edge Function
//
// クライアント（GitHub Pages 上の静的アプリ）から
//   POST { text?, imageBase64?, imageMime?, context }
// を受け取り、呼び出しユーザーの Supabase JWT を検証してから
// Google Gemini（無料枠）に読み取りを依頼し、結果の JSON を返す。
//
// 必要な Secret:
//   GEMINI_API_KEY  … Google AI Studio の API キー
// （SUPABASE_URL / SUPABASE_ANON_KEY は Edge Functions の
//   ランタイムが自動で環境変数に入れる）
// ============================================================

interface AiParseRequest {
  text?: string;
  imageBase64?: string;
  imageMime?: string;
  context?: {
    categories?: string[];
    favorites?: { name: string; amount: number; category: string }[];
    today?: string;
  };
  followup?: {
    items?: unknown[];
    message?: string;
  };
}

const FOLLOWUP_PROMPT = `
# 追加の言葉（フォローアップ）の扱い
ユーザーの最初の入力と、現在表示中の「登録前の提案（items）」、そしてユーザーの追加の言葉が渡された場合は、会話の続きとして解釈してください。
- 訂正（支払い方法・カテゴリ・金額・日付・メモ・種類の変更）なら、変更を反映した提案全体を items に返す。
- 以前の questions への回答なら、それを反映した提案全体を items に返す。
- 新しい別の買い物の話なら、その取引を items に追加して返す。
- 取り消しの意思（やめる・キャンセル・いらない等）なら items と questions は空配列にする。
- items は変更後の全件を返す（一部だけ返さない）。現在の提案の payment は日本語ラベルで渡されるので、出力も同じラベル体系を使う。
- 出力 JSON には "reply" フィールドも追加し、変更内容を伝える短い一文を入れる（例：「支払いをPASMOに変えたよ、お嬢」）。一人称は「俺」、相手の呼び方は「お嬢」、親しみやすい口調で。
`;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status: number): Response {
  return jsonResponse({ error: message }, status);
}

const SYSTEM_PROMPT = `あなたは日本の家計簿アプリの入力読み取り専用アシスタントです。
ユーザーの入力テキスト、またはレシート画像から、家計簿に登録する取引を抽出してください。

# 出力形式（厳守）
- 出力は JSON のみ。前置き・説明・コードフェンスは一切付けない。
- 形式:
{"items":[{"date":"YYYY-MM-DD","amount":1200,"category":"食費","memo":"内容の要約","payment":"楽天カード","kind":"expense"}],"questions":[{"field":"category","prompt":"質問文","choices":["選択肢1","選択肢2"]}]}
- items と questions は必ず両方含める（空なら空配列）。
- amount は円記号・カンマを含まない数値（税込）。
- kind は支出なら "expense"、収入（給与・ポイント獲得など）なら "income"。
- category は context.categories の中から最も合うものを1つ選ぶ。
- date は YYYY-MM-DD 形式。

# 読み取りルール
- 日付の指定が無ければ context.today を使う。「昨日」「一昨日」は today から数える。
- payment は原則「楽天カード」。入力に楽天ペイ・PayPayポイント・ゆうちょ・現金・PASMOの明記がある場合のみ、その支払い方法にする（値は「楽天カード」「楽天ペイ」「PayPayポイント」「ゆうちょ」「現金」「PASMO」のいずれか）。
- コンビニ等での合計が650円以上で、たばこを含む可能性が高い場合は、500円を「たばこ」カテゴリの別itemとして分割し、残額を本来のカテゴリにする。
- context.favorites（よく買うもの：名前・金額・カテゴリ）と一致する品目は、そのカテゴリ・金額で登録する。
- レシート画像の場合：明細の全行を品目ごとに1itemとして抽出し、それぞれにカテゴリを付ける。店舗名・日付が写っていれば使う。合計行・小計行・お預かり・お釣りは item にしない。
- 品目の内容が判別できないものは、推測で item に入れない。代わりに questions に入れて、考えられる選択肢を choices に挙げる。
- 金額が読み取れない場合も推測せず、questions で聞く。
- memo は品目や店名が分かる短い日本語にする。`;

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    return await handleRequest(req);
  } catch (e) {
    console.error("ai-parse unhandled error:", e);
    return errorResponse("サーバー内部でエラーが発生しました", 500);
  }
});

async function handleRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return errorResponse("POST で送信してください", 405);
  }

  // ---- JWT 検証：Supabase の /auth/v1/user に問い合わせる ----
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return errorResponse("ログインが必要です", 401);
  }
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  if (!supabaseUrl || !supabaseAnonKey) {
    return errorResponse("サーバー設定が不足しています", 500);
  }
  let userRes: Response;
  try {
    userRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: {
        Authorization: authHeader,
        apikey: supabaseAnonKey,
      },
    });
  } catch (_e) {
    return errorResponse("認証サーバーに接続できませんでした", 502);
  }
  if (!userRes.ok) {
    return errorResponse("ログインが確認できませんでした", 401);
  }

  // ---- リクエスト本体 ----
  let body: AiParseRequest;
  try {
    body = (await req.json()) as AiParseRequest;
  } catch (_e) {
    return errorResponse("JSON の形式が正しくありません", 400);
  }
  const text = (body.text ?? "").trim();
  const imageBase64 = body.imageBase64 ?? "";
  const imageMime = body.imageMime ?? "image/jpeg";
  const followup = body.followup ?? null;
  const followMessage = followup && typeof followup.message === "string"
    ? followup.message.trim()
    : "";
  if (!text && !imageBase64 && !followMessage) {
    return errorResponse("テキストか画像のどちらかが必要です", 400);
  }
  const ctx = body.context ?? {};
  const categories = Array.isArray(ctx.categories) ? ctx.categories : [];
  const favorites = Array.isArray(ctx.favorites) ? ctx.favorites : [];
  const today = typeof ctx.today === "string" && ctx.today
    ? ctx.today
    : new Date().toISOString().slice(0, 10);

  const geminiKey = Deno.env.get("GEMINI_API_KEY") ?? "";
  if (!geminiKey) {
    return errorResponse("AI の設定がまだ完了していません", 500);
  }

  // ---- Gemini へのリクエスト組み立て ----
  const contextText =
    `context: ${JSON.stringify({ categories, favorites, today })}`;
  let userText: string;
  if (followup && followMessage) {
    const curItems = Array.isArray(followup.items) ? followup.items : [];
    userText =
      `ユーザーの最初の入力:\n${text}\n\n現在の提案（items）:\n${JSON.stringify(curItems)}\n\nユーザーの追加の言葉:\n${followMessage}\n\n${contextText}`;
  } else {
    userText = text
      ? `ユーザーの入力:\n${text}\n\n${contextText}`
      : contextText;
  }
  const systemPrompt = followup && followMessage
    ? SYSTEM_PROMPT + FOLLOWUP_PROMPT
    : SYSTEM_PROMPT;
  const parts: unknown[] = [{ text: userText }];
  if (imageBase64) {
    parts.push({
      inline_data: { mime_type: imageMime, data: imageBase64 },
    });
  }

  console.log("ai-parse: calling Gemini, textLen=" + text.length + ", hasImage=" + (imageBase64 ? "yes" : "no"));
  const geminiUrl =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent";
  const geminiBody = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseMimeType: "application/json",
      temperature: 0.2,
    },
  });
  // Gemini の一時的な過負荷（503）・レート制限（429）は少し待って再試行する
  let geminiRes: Response | null = null;
  const retryDelays = [1200, 3500];
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, retryDelays[attempt - 1]));
      console.log("ai-parse: retrying Gemini, attempt " + (attempt + 1));
    }
    try {
      geminiRes = await fetch(geminiUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": geminiKey,
        },
        body: geminiBody,
      });
    } catch (_e) {
      geminiRes = null;
      continue;
    }
    if (geminiRes.status !== 429 && geminiRes.status !== 503) break;
  }
  if (!geminiRes) {
    return errorResponse("AI に接続できませんでした", 502);
  }
  console.log("ai-parse: Gemini status " + geminiRes.status);
  if (!geminiRes.ok) {
    const errBody = await geminiRes.text().catch(() => ""); console.log("ai-parse: Gemini error body: " + errBody.slice(0, 500));
    return errorResponse(`AI の呼び出しに失敗しました (${geminiRes.status})`, 502);
  }

  // ---- Gemini の応答から JSON を取り出す ----
  let rawText = "";
  try {
    const data = await geminiRes.json();
    const respParts = data?.candidates?.[0]?.content?.parts ?? [];
    rawText = respParts
      .map((p: { text?: string }) => p.text ?? "")
      .join("");
  } catch (_e) {
    return errorResponse("AI の応答を読み取れませんでした", 502);
  }
  let parsed: { items?: unknown; questions?: unknown; reply?: unknown };
  try {
    // 万一コードフェンスが付いていた場合は外してから解釈する
    const fence = "\u0060\u0060\u0060";
    let cleaned = rawText.trim();
    if (cleaned.startsWith(fence)) {
      cleaned = cleaned.slice(fence.length).replace(/^json/i, "").trim();
    }
    if (cleaned.endsWith(fence)) {
      cleaned = cleaned.slice(0, cleaned.length - fence.length).trim();
    }
    parsed = JSON.parse(cleaned);
  } catch (_e) {
    return errorResponse("AI の応答形式が正しくありませんでした", 502);
  }
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const questions = Array.isArray(parsed.questions) ? parsed.questions : [];
  const reply = typeof parsed.reply === "string" ? parsed.reply : "";
  return jsonResponse({ items, questions, reply });
}
