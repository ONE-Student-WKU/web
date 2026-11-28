const path = require('path');
// server/scripts에서 실행돼도 항상 리포지토리 루트의 .env를 찾도록 절대경로로 지정.
require('dotenv').config({ path: path.resolve(__dirname, '..', '..', '.env') });

const fs = require('fs');
const pool = require('../db');
const embeddingClient = require('../services/embeddingClient');

// server/scripts/seedRegulations.js
// 규정 문서를 챗봇이 찾을 수 있게 DB에 다시 넣는 시드 스크립트(재시딩의 규정 임베딩 단계)
//   - 정리 문서(db/regulations/<분류>/*.md)는 소제목마다, 학칙 원문(_source/*.txt)은 조마다 조각(청크)으로 자른다
//   - 조각을 6,000자씩 묶어 Voyage AI에서 임베딩(뜻을 숫자 배열로 바꾼 것)을 받는다
//   - 문서마다 한 트랜잭션으로 옛 문서를 지우고 새 문서와 조각을 저장한다(regulation_documents / regulation_chunks)
// 이미 있는 문서(제목 + source_type이 같음)는 건너뛴다
//   - 임베딩에 비용이 들어서다. 내용이 바뀐 문서를 다시 넣으려면 --force로 실행한다(운영 재시딩은 --force)

const REGULATIONS_ROOT = path.resolve(__dirname, '..', '..', 'db', 'regulations');
const SOURCE_DIR = path.join(REGULATIONS_ROOT, '_source');
const FORCE = process.argv.includes('--force');

// 원문(_source/*.txt) 파일명 -> 문서 제목/카테고리 매핑. 새 원문 파일이 추가되면 여기 등록.
const VERBATIM_DOCS = {
  '원광대학교_학칙_전문.txt': { title: '원광대학교 학칙 전문', category: '학칙' },
  '원광대학교_학칙시행규칙_전문.txt': { title: '원광대학교 학칙시행규칙 전문', category: '학칙시행규칙' },
  '원광대학교_수업관리규정_전문.txt': { title: '원광대학교 수업관리규정 전문', category: '수업관리규정' },
};
const VERBATIM_EFFECTIVE_DATE = '2026-06-26'; // db/regulations/_source/ 파일명의 개정일 기준(2026.06.26 최신본)

// 교육과정 책자 학년도: 제목의 "YYYY학년도"가 우선이고, 없으면 파일명 접두("2024_...md")를 쓴다. 학칙·수강신청 안내처럼
// 특정 해 책자가 아닌 현행 규정 문서는 null — 검색이 학번/학년도로 거르지 않는다(regulationService.selectChunksByYear).
function detectBookYear(title, fileName) {
  const fromTitle = title && title.match(/(\d{4})학년도/);
  if (fromTitle) return Number(fromTitle[1]);
  const fromFile = fileName && fileName.match(/^(\d{4})_/);
  return fromFile ? Number(fromFile[1]) : null;
}

// 임베딩과 모델에 보이는 청크 본문 맨 앞에 책자 학년도를 박는다. H1 제목은 청크에서 빠지기 때문에, 이게 없으면
// 해마다 소제목이 같은 청크들이 벡터상 구분되지 않는다.
function withBookYearHeader(chunks, bookYear) {
  if (!bookYear) return chunks;
  const header = `[${bookYear}학년도 교육과정 책자] `;
  return chunks.map((c) => (c.startsWith(header) ? c : header + c));
}

function listCuratedFiles() {
  const files = [];
  for (const entry of fs.readdirSync(REGULATIONS_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '_source') continue;
    const dirPath = path.join(REGULATIONS_ROOT, entry.name);
    for (const file of fs.readdirSync(dirPath)) {
      if (file.endsWith('.md')) files.push({ category: entry.name, filePath: path.join(dirPath, file) });
    }
  }
  return files;
}

// 정리 문서(.md)를 소제목(## · ###)마다 자른다
//   - matchAll로 경계 줄의 위치(index)를 찾고, 경계부터 다음 경계 직전까지 slice한다
//   - # 제목 줄은 조각에 넣지 않고 문서 제목으로만 쓴다
//   - 첫 소제목 앞 글(머리말)도 조각 하나가 된다
//   - 글자 수로 자르지 않는다: 조문이 중간에 끊기지 않게 문서에 이미 있는 구조로 자른다(같은 파일이면 늘 같은 조각)
//   - 제목 줄을 지우는 정규식은 LF 줄바꿈에서만 맞는다(Windows CRLF 파일로 로컬 시드를 돌리면 첫 조각에 제목이 남는다)
function chunkCuratedMarkdown(content) {
  const titleMatch = content.match(/^#\s+(.+)$/m);
  const title = titleMatch ? titleMatch[1].trim() : null;
  const sourceUrlMatch = content.match(/^출처:\s*(https?:\/\/\S+)/m);

  const body = content.replace(/^#\s+.+\n/, '');
  const headingRe = /^#{2,3}\s+.+$/gm;
  const matches = [...body.matchAll(headingRe)];

  const chunks = [];
  if (matches.length === 0) {
    if (body.trim()) chunks.push(body.trim());
  } else {
    const preamble = body.slice(0, matches[0].index).trim();
    if (preamble) chunks.push(preamble);

    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : body.length;
      const chunk = body.slice(start, end).trim();
      if (chunk) chunks.push(chunk);
    }
  }

  return { title, sourceUrl: sourceUrlMatch ? sourceUrlMatch[1] : null, chunks };
}

// 학칙 원문(.txt)을 "제N조"마다 자른다
//   - 첫 조 앞의 장 제목 · 개정 이력은 머리말 조각 하나로 남긴다
//   - "【별표 N】"도 경계로 잡는다: 없으면 부칙 마지막 조(시행일)에 별표 표(학과별 입학정원 등) 전체가 붙어 조각 하나가 수만 자가 된다
function chunkVerbatimText(content) {
  const articleRe = /^(?:제\d+조(?:\([^)]*\))?|【별표\s*\d+】)/gm;
  const matches = [...content.matchAll(articleRe)];

  const chunks = [];
  if (matches.length === 0) {
    if (content.trim()) chunks.push(content.trim());
    return chunks;
  }

  const preamble = content.slice(0, matches[0].index).trim();
  if (preamble) chunks.push(preamble);

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : content.length;
    const chunk = content.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
  }
  return chunks;
}

async function findExistingDocument(title, sourceType) {
  const [rows] = await pool.query(
    'SELECT id FROM regulation_documents WHERE title = ? AND source_type = ?',
    [title, sourceType]
  );
  return rows[0] || null;
}

// 조각을 묶음으로 나눈다(배치 처리). 묶음 하나가 Voyage 요청 한 번이다
//   - 합계가 6,000자를 넘기 직전까지 한 묶음에 담는다
//   - 조각마다 보내면: 분당 요청 3번(RPM, 1분에 3번) 한도에 막혀 느리다
//   - 문서를 통째로 보내면: 요청 하나가 분당 토큰 1만 개(TPM) 한도를 넘어, 몇 분을 기다려도 성공하지 못한다
//   - 한글은 토큰 하나에 대략 1.5~2자라 6,000자면 1만 토큰 아래로 들어온다
//   - 두 한도는 결제수단을 등록하지 않은 Voyage 계정 기준이다
const MAX_CHARS_PER_BATCH = 6000;

function splitIntoBatches(chunks) {
  const batches = [];
  let current = [];
  let currentLen = 0;

  for (const chunk of chunks) {

    // 지금 묶음에 조각이 있고 이 조각을 넣으면 6,000자를 넘는다 → 지금 묶음을 닫고 새 묶음을 시작한다
    //   - current.length > 0(가드 조건): 빈 묶음(조각이 0개인 묶음)을 닫지 않게 막는다
    //   - 빈 입력은 Voyage가 400으로 거절해서, 빈 묶음이 생기면 그 문서 재시딩이 실패한다(2026-11-27 확인)
    //   - 그래서 6,000자보다 큰 조각은 쪼개지지 않고 혼자 한 묶음이 된다
    if (current.length > 0 && currentLen + chunk.length > MAX_CHARS_PER_BATCH) {
      batches.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(chunk);
    currentLen += chunk.length;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// 시딩용 임베딩 설정: 학생이 기다리는 작업이 아니라서 챗봇보다 오래 버틴다
//   - maxRetries 6: 기다리면 풀리는 실패(429 · 5xx · 시간 초과 · 연결 끊김)는 6번까지 다시 보낸다
//   - timeoutMs 60000: 한 번에 60초까지 기다린다(Voyage가 23.7초 만에 답해 20초 상한에 3번 걸린 적이 있다, #412)
//   - retryTransient: 시간 초과 · 끊김 · 5xx도 재시도한다(챗봇은 끈다)
const SEED_EMBEDDING_OPTIONS = { maxRetries: 6, timeoutMs: 60000, retryTransient: true };

// 묶음마다 Voyage에서 임베딩을 받아, 조각 순서 그대로 한 배열로 이어 붙인다
//   - 하나라도 끝내 실패하면 오류를 던진다 → seedDocument가 DB 작업을 시작하기 전에 멈춘다
async function embedChunks(chunks) {
  const embeddings = [];
  for (const batch of splitIntoBatches(chunks)) {
    const batchEmbeddings = await embeddingClient.getEmbeddings(batch, 'document', SEED_EMBEDDING_OPTIONS);
    embeddings.push(...batchEmbeddings);
  }
  return embeddings;
}

// 새 문서를 DB에 쓴다(쓰는 손): seedDocument가 빌려 준 연결(conn)로 INSERT만 한다
//   - 문서 1행을 넣고, 그 id(insertId)로 조각 N행을 넣는다
//   - 임베딩은 JSON 칸에 저장하고, 질문과의 비교(코사인)는 챗봇 서버에서 한다
//   - 트랜잭션 시작 · commit · rollback · 연결 반납은 하지 않는다(seedDocument가 한다)
async function writeDocument(conn, { title, category, sourceType, sourceUrl, effectiveDate, bookYear, chunks }, embeddings) {
  const [result] = await conn.query(
    'INSERT INTO regulation_documents (title, category, source_type, source_url, effective_date, book_year) VALUES (?, ?, ?, ?, ?, ?)',
    [title, category, sourceType, sourceUrl ?? null, effectiveDate ?? null, bookYear ?? null]
  );
  const documentId = result.insertId;

  for (let i = 0; i < chunks.length; i++) {
    await conn.query(
      'INSERT INTO regulation_chunks (document_id, chunk_index, content, embedding) VALUES (?, ?, ?, ?)',
      [documentId, i, chunks[i], JSON.stringify(embeddings[i])]
    );
  }
}

// 문서 하나를 반영한다(관리자): 임베딩을 다 받은 뒤, 문서 하나를 트랜잭션 하나로 바꿔 넣는다
//   - 조각이 0개거나, 이미 있는데 --force가 아니면: 건너뛴다
//   - 임베딩을 먼저 다 받는다: 여기서 실패하면 DB를 건드리기 전이라 옛 문서가 그대로 남고, 챗봇은 옛 문서로라도 답한다
//   - 문서 행을 먼저 넣었다면: 실패 때 조각 없는 빈 문서만 남고, 다음 실행에서 "이미 있음"으로 건너뛰어 영영 다시 안 넣어진다
//   - 옛 문서를 먼저 지웠다면: 실패 때 그 문서가 검색에서 빠진다(#465)
async function seedDocument({ title, category, sourceType, sourceUrl, effectiveDate, bookYear = null, chunks }, { force = FORCE } = {}) {
  if (chunks.length === 0) {
    console.warn(`[SKIP] ${title}: 청크가 비어있음`);
    return 0;
  }

  const existing = await findExistingDocument(title, sourceType);
  if (existing && !force) {
    console.log(`[SKIP] ${title} (이미 임베딩됨, 재실행하려면 --force)`);
    return 0;
  }

  const embeddings = await embedChunks(chunks);

  // 연결 하나를 빌려 끝까지 이것만 쓴다(트랜잭션은 연결 하나에 붙는 상태)
  //   - pool.query는 한 줄씩 바로 확정돼서, DELETE가 먼저 확정되고 INSERT가 실패하면 되돌릴 수 없다
  const conn = await pool.getConnection();
  try {

    // 옛 문서 삭제와 새 문서 저장을 한 번에 한다(원자성: 다 되거나 하나도 안 되거나)
    //   - 옛 문서 1행만 지우면 옛 조각은 ON DELETE CASCADE로 같이 지워진다
    //   - commit 전까지는 다른 연결(챗봇)에 옛 문서가 보인다(격리성). 학생은 옛 → 새로 한 번에 바뀐 것만 본다
    await conn.beginTransaction();
    if (existing) await conn.query('DELETE FROM regulation_documents WHERE id = ?', [existing.id]);
    await writeDocument(conn, { title, category, sourceType, sourceUrl, effectiveDate, bookYear, chunks }, embeddings);
    await conn.commit();
  } catch (err) {

    // 중간에 실패하면 DELETE까지 없던 일로 되돌리고 오류를 위로 던진다
    await conn.rollback();
    throw err;
  } finally {

    // 성공 · 실패와 상관없이 빌린 연결을 풀에 돌려준다
    conn.release();
  }
  console.log(`[OK] ${title}: ${chunks.length}개 청크`);
  return chunks.length;
}

async function seedCuratedDocs() {
  let total = 0;
  for (const { category, filePath } of listCuratedFiles()) {
    const content = fs.readFileSync(filePath, 'utf-8');
    const { title, sourceUrl, chunks } = chunkCuratedMarkdown(content);
    const docTitle = title || path.basename(filePath, '.md');
    const bookYear = detectBookYear(docTitle, path.basename(filePath));
    total += await seedDocument({
      title: docTitle,
      category,
      sourceType: 'CURATED',
      sourceUrl,
      effectiveDate: null,
      bookYear,
      chunks: withBookYearHeader(chunks, bookYear),
    });
  }
  return total;
}

async function seedVerbatimDocs() {
  let total = 0;
  const files = fs.readdirSync(SOURCE_DIR).filter((f) => f.endsWith('.txt'));

  for (const file of files) {
    const meta = VERBATIM_DOCS[file];
    if (!meta) {
      console.warn(`[SKIP] ${file}: VERBATIM_DOCS에 제목/카테고리 매핑이 없음`);
      continue;
    }
    const content = fs.readFileSync(path.join(SOURCE_DIR, file), 'utf-8');
    const chunks = chunkVerbatimText(content);
    total += await seedDocument({
      title: meta.title,
      category: meta.category,
      sourceType: 'VERBATIM',
      sourceUrl: null,
      effectiveDate: VERBATIM_EFFECTIVE_DATE,
      chunks,
    });
  }
  return total;
}

// 정리 문서 → 학칙 원문 순서로 모든 문서를 반영한다
//   - 한 문서라도 끝내 실패하면 catch로 와서 멈춘다: 그 문서와 뒤 문서는 옛 버전으로 남는다(앞 문서는 이미 새 버전이라 버전이 섞일 수 있다)
//   - "규정 시딩 실패:" 문구와 종료 코드 1을 GitHub Actions(scripts/ci/wait-reseed.sh)가 보고 실패로 판정한다
async function run() {
  try {
    const curatedCount = await seedCuratedDocs();
    const verbatimCount = await seedVerbatimDocs();
    console.log(`규정 임베딩 시딩 완료 (정리 문서 ${curatedCount}청크, 원문 ${verbatimCount}청크)`);
  } catch (err) {
    console.error('규정 시딩 실패:', err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

// 직접 실행하면 시딩한다. 테스트와 CI 래퍼(scripts/ci/seed-regulations-stub.js)는 불러온 뒤 필요한 함수를 부른다.
if (require.main === module) run();

module.exports = { run, seedDocument };
