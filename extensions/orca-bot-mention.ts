// `@bot:<name>` in a Pi running in an Orca terminal, mirroring the Chat UI's bot mention:
// completion lists this computer's Orca bots, and a sent message carries an <orca_context>
// telling the agent how to ask each named bot (Orca's own botMentionContext wording).
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

type Bot = { id: string; name: string; paused: boolean; specialty?: string | null };

const MENTION = /(?:^|\s)@bot:([\w.-]+)/g;
const CACHE_MS = 60_000;

export const slug = (name: string): string =>
	name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

// Bot-written text stays one line of prose inside the context block.
const inert = (text: string): string =>
	text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function mentionContext(text: string, bots: readonly Bot[]): string | null {
	const named = new Map<string, Bot>();
	for (const [, key] of text.matchAll(MENTION)) {
		const bot = bots.find((b) => b.id === key || slug(b.name) === key.toLowerCase());
		if (bot && !bot.paused) named.set(bot.id, bot);
	}
	if (named.size === 0) return null;
	const lines = [...named.values()].map((bot) => {
		const about = bot.specialty ? ` (${JSON.stringify(inert(bot.specialty))})` : "";
		// Ids only in the command: a name typed there could carry anything.
		return `${inert(bot.name)} is the user's Orca bot${about}. To ask it, run \`orca orchestration send --to bot:${bot.id} --type question|handoff --subject … --body …\`; don't message it unless asked.`;
	});
	return `<orca_context>${lines.join("\n")}</orca_context>`;
}

export default function (pi: ExtensionAPI): void {
	if (!process.env.ORCA_TERMINAL_HANDLE && !process.env.ORCA_PANE_KEY) return;

	let cached: { at: number; bots: Promise<Bot[]> } | undefined;
	const loadBots = (): Promise<Bot[]> => {
		if (cached && Date.now() - cached.at < CACHE_MS) return cached.bots;
		const bots = pi
			.exec("orca", ["bot", "list", "--json"], { timeout: 5_000 })
			.then((r) => (r.code === 0 ? ((JSON.parse(r.stdout).result?.bots ?? []) as Bot[]) : []))
			.catch(() => [] as Bot[]);
		cached = { at: Date.now(), bots };
		return bots;
	};

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		void loadBots();
		ctx.ui.addAutocompleteProvider((current) => ({
			triggerCharacters: ["@"],
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
				const atToken = before.match(/(?:^|[ \t])@([^\s@]*)$/)?.[1];
				const base = await current.getSuggestions(lines, cursorLine, cursorCol, options);
				if (atToken === undefined) return base;
				const query = ("bot:".startsWith(atToken) ? "" : atToken.replace(/^bot:/, "")).toLowerCase();
				const items: AutocompleteItem[] = (await loadBots())
					.filter((b) => !b.paused && (slug(b.name).includes(query) || b.name.toLowerCase().includes(query)))
					.map((b) => ({ value: `@bot:${slug(b.name)}`, label: `@${b.name}`, description: b.specialty ?? "Orca bot" }));
				if (options.signal.aborted || items.length === 0) return base;
				const prefix = `@${atToken}`;
				return { prefix, items: base?.prefix === prefix ? [...items, ...base.items] : items };
			},
			applyCompletion: (lines, cursorLine, cursorCol, item, prefix) =>
				current.applyCompletion(lines, cursorLine, cursorCol, item, prefix),
			shouldTriggerFileCompletion: (lines, cursorLine, cursorCol) =>
				current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true,
		}));
	});

	pi.on("input", async (event) => {
		if (event.source === "extension" || !event.text.includes("@bot:")) return { action: "continue" };
		const context = mentionContext(event.text, await loadBots());
		return context ? { action: "transform", text: `${event.text}\n\n${context}` } : { action: "continue" };
	});
}
