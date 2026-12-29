// کشف خودکار کانال‌ها/خوراک‌های جدید از متن پیام‌ها.
export type DiscoveredChannel = {
  username: string;
  mentions: number;
};

export function discoverChannels(
  texts: string[],
  known: Iterable<string> = [],
): DiscoveredChannel[] {
  const knownSet = new Set(Array.from(known).map((k) => k.toLowerCase()));
  const counts = new Map<string, number>();
  const re = /(?:t\.me\/(?:s\/)?|@)([a-z][a-z0-9_]{4,31})/gi;
  for (const text of texts) {
    if (!text) continue;
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(text)) !== null) {
      const u = m[1].toLowerCase();
      if (u.endsWith("bot")) continue;
      if (knownSet.has(u)) continue;
      counts.set(u, (counts.get(u) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([username, mentions]) => ({ username, mentions }))
    .sort((a, b) => b.mentions - a.mentions);
}

export function discoverFromPosts(
  posts: { text: string; forwardedFrom?: string | null }[],
  known: Iterable<string> = [],
): DiscoveredChannel[] {
  const texts = posts.map((p) =>
    [p.text, p.forwardedFrom].filter(Boolean).join(" "),
  );
  return discoverChannels(texts, known);
}

const domains: Record<string, string> = {
  "t.me": "tg",
  "ble.ir": "bale",
  "eitaa.com": "eitaa",
  "rubika.ir": "rubika",
};

export type Candidate = DiscoveredChannel & { id: string; platform: string };

export function discoverSources(
  posts: {
    id: string;
    text: string;
    links?: string[];
    forwardedFrom?: string | null;
  }[],
  known: string[],
): Candidate[] {
  const existing = new Set(known.map((id) => id.toLowerCase()));
  const candidates = new Map<string, Candidate>();
  const link =
    /(?<![\w./@-])(?:https?:\/\/)?(?:www\.)?(t\.me|ble\.ir|eitaa\.com|rubika\.ir)\/(?:s\/)?([a-z][a-z0-9_]{2,31})(?![\w-])/gi;
  for (const post of posts) {
    const seen = new Set<string>();
    const add = (platform: string, value: string) => {
      const username = platform === "tg" ? value.toLowerCase() : value;
      const id = platform + ":" + username;
      const key = id.toLowerCase();
      if (
        existing.has(key) ||
        seen.has(key) ||
        /bot$|^(?:share|joinchat|addstickers|proxy|login|start|invite)$/i.test(
          username,
        )
      )
        return;
      if (platform === "tg" && username.length < 5) return;
      seen.add(key);
      const candidate = candidates.get(key) ?? {
        id,
        platform,
        username,
        mentions: 0,
      };
      candidate.mentions++;
      candidates.set(key, candidate);
    };
    const text = [post.text, post.forwardedFrom, ...(post.links ?? [])].join(
      " ",
    );
    for (const match of text.matchAll(link))
      add(domains[match[1].toLowerCase()], match[2]);
    const platform = post.id.split(":")[0];
    if (["tg", "bale", "eitaa", "rubika"].includes(platform))
      for (const match of text.matchAll(
        /(?<![\w.])@([a-z][a-z0-9_]{2,31})(?!\w)/gi,
      ))
        add(platform, match[1]);
  }
  return [...candidates.values()]
    .sort((a, b) => b.mentions - a.mentions)
    .slice(0, 100);
}
