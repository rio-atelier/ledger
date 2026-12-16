// ============================================================
// recipe-parse — レシピアプリの AI 下書き作成用 Edge Function
//
// クライアント（GitHub Pages 上の静的アプリ）から
//   POST { mode, text?, imageBase64?, imageMime?, ingredients? }
// を受け取り、呼び出しユーザーの Supabase JWT を検証してから
// Google Gemini（無料枠）に解析を依頼し、レシピの「下書き」JSON
// のみを返す。
//
// mode は3種:
//   "text"     … 貼り付けテキストをレシピ下書きに構造化する
//   "photo"    … レシピ写真（本・手書き・スクショ）を下書き化する
//   "generate" … 使い切りたい材料リストから1品を下書き提案する
//
// この関数は下書きを返すだけで、保存は一切しない。
// DB への書き込みコードは意図的に含めていない
// （保存はクライアント側でユーザーが確認・修正した後に行う）。
//
// 必要な Secret:
//   GEMINI_API_KEY  … Google AI Studio の API キー
//                     （家計簿 ai-parse と同じ Secret を流用する）
// （SUPABASE_URL / SUPABASE_ANON_KEY は Edge Functions の
//   ランタイムが自動で環境変数に入れる）
//
// 構成は家計簿 ai-parse（supabase/functions/ai-parse/index.ts）の
// CORS・JWT 検証・Gemini 呼び出し・レスポンス整形のパターンを
// 踏襲している。家計簿固有のプロンプトやルールは持ち込んでいない。
// ============================================================

type RecipeParseMode = "text" | "photo" | "generate";

interface RecipeParseRequest {
  mode?: string;
  text?: string;
  imageBase64?: string;
  imageMime?: string;
  ingredients?: string[];
}

interface RecipeIngredient {
  name: string;
  amount: string;
}

interface RecipeNutrition {
  caloriesKcal: number | null;
  carbsG: number | null;
  fatG: number | null;
  fiberG: number | null;
  proteinG: number | null;
  saltG: number | null;
}

interface RecipeDraft {
  title: string;
  description: string;
  ingredients: RecipeIngredient[];
  steps: string[];
  servingsCount: number | null;
  servingsLabel: string;
  sourceName: string;
  sourceUrl: string;
  tagNames: string[];
  memo: string;
  nutrition: RecipeNutrition;
}

// ---- 入力サイズ上限 ----
// テキストは貼り付け用途を想定した上限。
const MAX_TEXT_LENGTH = 20000;
// 画像は Base64 文字列の長さで判定する（約10MB分の目安）。
const MAX_IMAGE_BASE64_LENGTH = 14000000;
// 材料リスト（generate モード）の上限。
const MAX_INGREDIENTS_COUNT = 50;
const MAX_INGREDIENT_LENGTH = 100;
// 対応する画像形式（Gemini の inline_data が受け付けるもの）。
const ALLOWED_IMAGE_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
];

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

// ---- プロンプト（レシピ側ルール） ----
// 3モード共通の出力形式とルール。モード固有の指示は後段で足す。
const COMMON_PROMPT = `あなたは日本のレシピアプリの下書き作成専用アシスタントです。
入力された内容から、レシピの「下書き」を1件だけ作ってください。
この下書きはユーザーが確認・修正してから保存するもので、あなたが保存することはありません。

# 出力形式（厳守）
- 出力は JSON のみ。前置き・説明・コードフェンスは一切付けない。
- 形式:
{"draft":{"title":"料理名","description":"料理の簡単な説明（無ければ空文字）","ingredients":[{"name":"材料名","amount":"分量（原文表現のまま）"}],"steps":["手順1","手順2"],"servingsCount":2,"servingsLabel":"2人分","sourceName":"出典名（無ければ空文字）","sourceUrl":"出典URL（無ければ空文字）","tagNames":["タグ"],"memo":"補足メモ（無ければ空文字）","nutrition":{"caloriesKcal":null,"carbsG":null,"fatG":null,"fiberG":null,"proteinG":null,"saltG":null}}}
- draft の全フィールドを必ず含める。分からない項目は推測で埋めず、文字列は空文字、配列は空配列、数値は null にする。

# レシピ側ルール（厳守）
- title は料理名だけにする。「簡単！」「絶品」などの宣伝文句や、説明文を付けない。
- ingredients の amount は原文の表現をそのまま保つ。「大さじ1/2」「小さじ1/3～1/2」「少々」「適量」のような表現を、数値への換算や別の単位への変換で書き換えない。分量の記載が無い材料は amount を空文字にする。
- ingredients の name は材料名だけにする（分量や切り方は name に入れない）。
- steps は1手順を1要素にし、原文の順序を保つ。手順が読み取れない・書かれていない場合は推測で作らず、空配列にする。
- 読み取れない項目、入力に無い項目は、推測で埋めず空にする。
- servingsCount は人数が数値で分かる場合のみ数値にする（例:「2人分」→ 2）。分からなければ null。servingsLabel は原文の表記を保つ（例:「2人分」「大きめ1個分」）。分からなければ空文字。
- sourceName / sourceUrl は入力に明記されている場合のみ入れる。URL らしき文字列が無いのに作らない。
- tagNames は入力内容から素直に付ける短いタグを最大5個まで。無理に付けない。
- nutrition は入力に数値が明記されている項目だけ数値にする。書かれていない項目は null のままにし、推測で計算しない。
- memo には、保存時に役立つ補足（置き換え材料、注意点など）が入力にあれば短く入れる。無ければ空文字。`;

const MODE_PROMPTS: Record<RecipeParseMode, string> = {
  text: `# 今回のタスク（テキスト取り込み）
ユーザーが貼り付けたテキストを、上記の形式のレシピ下書きに構造化してください。
材料と分量の対応、手順の区切りは原文どおりに読み取ってください。
レシピと関係ない文章（広告文、感想など）は下書きに含めないでください。`,
  photo: `# 今回のタスク（写真取り込み）
レシピの写真（料理本・雑誌、手書きメモ、画面のスクリーンショットなど）を読み取り、上記の形式のレシピ下書きにしてください。
写真から読み取れない文字や項目は、推測で埋めず空にしてください。
複数のレシピが写っている場合は、最も大きく・中心に写っている1件だけを対象にしてください。`,
  generate: `# 今回のタスク（材料から提案）
ユーザーが使い切りたい材料のリストから、その材料を中心に使うレシピを1品だけ提案し、上記の形式の下書きにしてください。
- 材料リストにある材料はできるだけ使う。家庭にある一般的な調味料（塩、こしょう、しょうゆ、みりん、砂糖、油など）は追加してよいが、それ以外の新しい主材料は足さない。
- ingredients には提案レシピで実際に使う材料と、家庭向けの具体的な分量を入れる（このモードでは分量は提案として書いてよい）。
- steps は家庭で再現できる具体的な手順を順番に書く。
- servingsCount は 2、servingsLabel は「2人分」を基本とする。
- sourceName / sourceUrl は空にする（実在しない出典を作らない）。
- nutrition は全項目 null にする（推測で数値を付けない）。
- description には、どの材料を使い切る提案なのかが分かる一文を入れる。`,
};

Deno.serve(async (req: Request): Promise<Response> => {
  try {
    return await handleRequest(req);
  } catch (e) {
    console.error("recipe-parse unhandled error:", e);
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
  let body: RecipeParseRequest;
  try {
    body = (await req.json()) as RecipeParseRequest;
  } catch (_e) {
    return errorResponse("JSON の形式が正しくありません", 400);
  }

  // ---- 入力バリデーション ----
  const mode = body.mode ?? "";
  if (mode !== "text" && mode !== "photo" && mode !== "generate") {
    return errorResponse(
      "mode が正しくありません（\"text\" / \"photo\" / \"generate\" のいずれかを指定してください）",
      400,
    );
  }
  const validMode = mode as RecipeParseMode;

  const text = (body.text ?? "").trim();
  const imageBase64 = body.imageBase64 ?? "";
  const imageMime = body.imageMime ?? "image/jpeg";
  const rawIngredients = Array.isArray(body.ingredients)
    ? body.ingredients
    : [];
  const ingredientNames = rawIngredients
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  if (text.length > MAX_TEXT_LENGTH) {
    return errorResponse("テキストが長すぎます（2万文字以内にしてください）", 400);
  }
  if (imageBase64.length > MAX_IMAGE_BASE64_LENGTH) {
    return errorResponse("画像が大きすぎます（小さくしてから送ってください）", 400);
  }
  if (imageBase64 && !ALLOWED_IMAGE_MIMES.includes(imageMime)) {
    return errorResponse("対応していない画像形式です（JPEG / PNG / WebP などを使ってください）", 400);
  }
  if (ingredientNames.length > MAX_INGREDIENTS_COUNT) {
    return errorResponse(`材料は${MAX_INGREDIENTS_COUNT}個までにしてください`, 400);
  }
  if (ingredientNames.some((v) => v.length > MAX_INGREDIENT_LENGTH)) {
    return errorResponse("材料名が長すぎます", 400);
  }

  if (validMode === "text" && !text) {
    return errorResponse("取り込むテキストが空です", 400);
  }
  if (validMode === "photo" && !imageBase64) {
    return errorResponse("レシピの写真が必要です", 400);
  }
  if (validMode === "generate" && ingredientNames.length === 0) {
    return errorResponse("使い切りたい材料を1つ以上指定してください", 400);
  }

  const geminiKey = Deno.env.get("GEMINI_API_KEY") ?? "";
  if (!geminiKey) {
    return errorResponse("AI の設定がまだ完了していません", 500);
  }

  // ---- Gemini へのリクエスト組み立て ----
  const systemPrompt = COMMON_PROMPT + "\n\n" + MODE_PROMPTS[validMode];
  let userText: string;
  if (validMode === "text") {
    userText = `ユーザーが貼り付けたテキスト:\n${text}`;
  } else if (validMode === "photo") {
    userText = text
      ? `写真と一緒に送られたメモ:\n${text}`
      : "添付した写真のレシピを読み取ってください。";
  } else {
    userText =
      `使い切りたい材料:\n${ingredientNames.map((v) => `- ${v}`).join("\n")}` +
      (text ? `\n\n補足:\n${text}` : "");
  }
  const parts: unknown[] = [{ text: userText }];
  if (validMode === "photo" && imageBase64) {
    parts.push({
      inline_data: { mime_type: imageMime, data: imageBase64 },
    });
  }

  console.log(
    "recipe-parse: calling Gemini, mode=" + validMode +
      ", textLen=" + text.length +
      ", hasImage=" + (imageBase64 ? "yes" : "no") +
      ", ingredients=" + ingredientNames.length,
  );
  const geminiUrl =
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent";
  const geminiBody = JSON.stringify({
    systemInstruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: "user", parts }],
    generationConfig: {
      responseMimeType: "application/json",
      temperature: validMode === "generate" ? 0.7 : 0.2,
    },
  });
  // Gemini の一時的な過負荷（503）・レート制限（429）は少し待って再試行する
  let geminiRes: Response | null = null;
  const retryDelays = [1200, 3500];
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, retryDelays[attempt - 1]));
      console.log("recipe-parse: retrying Gemini, attempt " + (attempt + 1));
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
  console.log("recipe-parse: Gemini status " + geminiRes.status);
  if (!geminiRes.ok) {
    const errBody = await geminiRes.text().catch(() => "");
    console.log("recipe-parse: Gemini error body: " + errBody.slice(0, 500));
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
  let parsed: { draft?: unknown };
  try {
    // 万一コードフェンスが付いていた場合は外してから解釈する
    const fence = "```";
    let cleaned = rawText.trim();
    if (cleaned.startsWith(fence)) {
      cleaned = cleaned.slice(fence.length).replace(/^json/i, "").trim();
    }
    if (cleaned.endsWith(fence)) {
      cleaned = cleaned.slice(0, cleaned.length - fence.length).trim();
    }
    parsed = JSON.parse(cleaned) as { draft?: unknown };
  } catch (_e) {
    return errorResponse("AI の応答形式が正しくありませんでした", 502);
  }

  const draft = normalizeDraft(parsed.draft);
  if (!draft) {
    return errorResponse("AI の応答にレシピの下書きが含まれていませんでした", 502);
  }
  return jsonResponse({ draft });
}

// ---- 下書きの整形 ----
// Gemini の応答を、欠けたフィールドや型の揺れがあっても
// クライアントが扱える決まった形にそろえる。
// 値の推測や換算はしない（文字列はそのまま、数値以外は null）。
function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function normalizeDraft(raw: unknown): RecipeDraft | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;

  const ingredients: RecipeIngredient[] = [];
  if (Array.isArray(d.ingredients)) {
    for (const item of d.ingredients) {
      if (!item || typeof item !== "object") continue;
      const ing = item as Record<string, unknown>;
      const name = asString(ing.name).trim();
      if (!name) continue;
      ingredients.push({ name, amount: asString(ing.amount) });
    }
  }

  const steps: string[] = [];
  if (Array.isArray(d.steps)) {
    for (const step of d.steps) {
      if (typeof step !== "string") continue;
      const s = step.trim();
      if (s) steps.push(s);
    }
  }

  const tagNames: string[] = [];
  if (Array.isArray(d.tagNames)) {
    for (const tag of d.tagNames) {
      if (typeof tag !== "string") continue;
      const t = tag.trim();
      if (t) tagNames.push(t);
    }
  }

  const rawNutrition =
    d.nutrition && typeof d.nutrition === "object"
      ? (d.nutrition as Record<string, unknown>)
      : {};
  const nutrition: RecipeNutrition = {
    caloriesKcal: asNumberOrNull(rawNutrition.caloriesKcal),
    carbsG: asNumberOrNull(rawNutrition.carbsG),
    fatG: asNumberOrNull(rawNutrition.fatG),
    fiberG: asNumberOrNull(rawNutrition.fiberG),
    proteinG: asNumberOrNull(rawNutrition.proteinG),
    saltG: asNumberOrNull(rawNutrition.saltG),
  };

  return {
    title: asString(d.title).trim(),
    description: asString(d.description),
    ingredients,
    steps,
    servingsCount: asNumberOrNull(d.servingsCount),
    servingsLabel: asString(d.servingsLabel),
    sourceName: asString(d.sourceName),
    sourceUrl: asString(d.sourceUrl),
    tagNames,
    memo: asString(d.memo),
    nutrition,
  };
}
