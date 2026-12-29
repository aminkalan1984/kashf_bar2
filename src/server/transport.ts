export function retryTime(header: string | null) {
  if (!header) return 0;
  const time = /^\d+$/.test(header)
    ? Date.now() + Number(header) * 1000
    : Date.parse(header);
  return Number.isSafeInteger(time) ? time : 0;
}

export async function boundedText(response: Response, limit = 2500000) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error("اندازهٔ پاسخ بیش از حد مجاز است.");
    }
    body += decoder.decode(value, { stream: true });
  }
  return body + decoder.decode();
}

export type Validators = {
  key: string;
  etag: string | null;
  modified: string | null;
};
