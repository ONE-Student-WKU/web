// server/services/embeddingClient.js
// Voyage AI에 글을 보내 임베딩(뜻을 숫자 배열로 바꾼 것)을 받아 오는 공용 도구
//   - 시딩(scripts/seedRegulations.js): 규정 조각 묶음을 'document'로 보낸다. 기다려도 되니 오래 재시도한다
//   - 챗봇(routes/chat.js): 학생 질문 하나를 'query'로 보낸다. 학생이 기다리니 빨리 포기한다
//   - 문서 조각의 숫자 배열은 시딩 때 DB에 저장해 두고, 챗봇은 질문만 받아 비교에 쓴다(질문의 배열은 저장 안 함)
// Claude(Anthropic)에는 임베딩 API가 없어서 Anthropic이 추천하는 Voyage AI를 쓴다

const VOYAGE_API_URL = 'https://api.voyageai.com/v1/embeddings';
const MODEL = 'voyage-3-lite';

// 아래 기본값은 챗봇 실시간 요청 기준이다. 시딩은 호출할 때 더 큰 값을 넘긴다
//   - 시딩 기준(6번 × 21초)을 챗봇에 쓰면 429가 났을 때 학생이 최악 126초를 기다린다
const DEFAULT_MAX_RETRIES = 2;

// 시도 한 번의 상한: Voyage가 답을 안 주면 요청이 무기한 붙잡히지 않게 끊는다
//   - 429 뒤에 일부러 기다리는 시간(delayMs)과는 다르다
const REQUEST_TIMEOUT_MS = 20000;

// 일시적 실패(시간 초과 · 끊김 · 5xx) 재시도 사이의 기본 대기. 시도마다 늘린다(5초 → 10초 → 15초 …)
const TRANSIENT_RETRY_DELAY_MS = 5000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 응답을 받기 전에 끊긴 실패인지 본다(기다리면 풀릴 수 있는 실패)
//   - TimeoutError · AbortError: 시간 초과(AbortSignal.timeout)
//   - TypeError: fetch가 연결 자체에 실패
function isTransientFetchError(err) {
  return err && (err.name === 'TimeoutError' || err.name === 'AbortError' || err.name === 'TypeError');
}

// Voyage에 요청을 보내고, 실패 종류에 따라 다시 보내거나 멈춘다
//   - 시간 초과 · 연결 끊김 · 5xx: Voyage 쪽 사정. retryTransient일 때만(시딩) 점점 길게 기다렸다 재시도
//   - 429(분당 한도 초과): Retry-After만큼, 없으면 21초(분당 3번 주기) 기다렸다 재시도. 결제수단을 등록하면 이 한도가 풀린다
//   - 400 등: 우리 요청 내용이 틀린 것(빈 입력 등)이라 다시 보내도 같다. 바로 오류를 던진다
//   - 재시도는 maxRetries번까지다. 넘으면 마지막 오류를 던진다
//   - 시딩에서 재시도를 켠 이유: Voyage가 23.7초 만에 답해 20초 상한에 3번 걸렸고, 그 문서가 갱신되지 못했다(#412)
async function requestEmbeddings(texts, inputType, { maxRetries, timeoutMs, retryTransient, transientDelayMs }) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(VOYAGE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.VOYAGE_API_KEY}`,
        },
        body: JSON.stringify({ model: MODEL, input: texts, input_type: inputType }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (retryTransient && attempt < maxRetries && isTransientFetchError(err)) {
        const delayMs = transientDelayMs * (attempt + 1);
        console.warn(`[RETRY] Voyage 요청 실패(${err.name}) — ${Math.round(delayMs / 1000)}초 대기 후 재시도 (${attempt + 1}/${maxRetries})`);
        await sleep(delayMs);
        continue;
      }
      throw err;
    }

    if (res.ok) return res.json();

    if (retryTransient && res.status >= 500 && attempt < maxRetries) {
      const delayMs = transientDelayMs * (attempt + 1);
      console.warn(`[RETRY] Voyage ${res.status} — ${Math.round(delayMs / 1000)}초 대기 후 재시도 (${attempt + 1}/${maxRetries})`);
      await sleep(delayMs);
      continue;
    }

    if (res.status === 429 && attempt < maxRetries) {
      const retryAfterHeader = Number(res.headers.get('retry-after'));
      const delayMs = retryAfterHeader > 0 ? retryAfterHeader * 1000 : 21000;
      console.warn(`[RATE_LIMIT] Voyage 429 — ${Math.round(delayMs / 1000)}초 대기 후 재시도 (${attempt + 1}/${maxRetries})`);
      await sleep(delayMs);
      continue;
    }

    const errText = await res.text();
    throw new Error(`VOYAGE_API_ERROR: ${res.status} ${errText}`);
  }
}

// 글 여러 개(get + Embeddings)의 임베딩을 받아, 보낸 순서 그대로의 숫자 배열 목록으로 돌려준다
//   - inputType: 문서 조각은 'document', 학생 질문은 'query'(Voyage가 비대칭 임베딩으로 검색을 더 정확하게 한다)
//   - 옵션을 안 넘기면 챗봇 기준 기본값을 쓴다. 시딩은 maxRetries · timeoutMs · retryTransient를 직접 넘긴다
async function getEmbeddings(texts, inputType, {
  maxRetries = DEFAULT_MAX_RETRIES,
  timeoutMs = REQUEST_TIMEOUT_MS,
  retryTransient = false,
  transientDelayMs = TRANSIENT_RETRY_DELAY_MS,
} = {}) {
  const data = await requestEmbeddings(texts, inputType, { maxRetries, timeoutMs, retryTransient, transientDelayMs });

  // 앞 data는 응답 JSON 전체, .data는 그 안의 결과 목록이다
  //   - sort: index 오름차순(a - b가 음수면 a가 앞) → 보낸 조각 순서와 맞춘다. 안 맞추면 조각과 숫자 배열이 엇갈려 저장될 수 있다
  //   - map: 원소마다 embedding(숫자 배열)만 꺼낸다
  return data.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
}

// 글 하나(get + Embedding)의 임베딩만 받는다(챗봇 질문용). getEmbeddings에 한 개짜리 목록을 넘긴다
async function getEmbedding(text, inputType, options) {
  const [embedding] = await getEmbeddings([text], inputType, options);
  return embedding;
}

module.exports = {
  getEmbedding,
  getEmbeddings,
};
