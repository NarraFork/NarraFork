import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import type { SessionAttentionCursor } from "@shared/human-attention";
import { ValidationError } from "../lib/errors";
import { settings } from "../lib/settings";

export interface SessionPosition {
	blocking: boolean;
	createdAt: string;
	id: string;
}

/** The keyset may end on an invisible outline change or a stale tool row. Never reveal its
 * identity, or accept a position copied from another account or session. This is only a
 * sorting key, not authority: each page must still recheck the source ACLs. */
export function sessionPositionCodec(cursor: SessionAttentionCursor, userId: string) {
	const key = createHmac("sha256", settings.auth.jwtSecret)
		.update(JSON.stringify(["session_attention", cursor.v, userId, cursor.narratorId]))
		.digest();
	return {
		read(): SessionPosition | null {
			if (!cursor.after) return null;
			try {
				const raw = Buffer.from(cursor.after, "base64url");
				if (raw.toString("base64url") !== cursor.after) throw new Error("Invalid encoding");
				const cipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
				cipher.setAuthTag(raw.subarray(12, 28));
				const text = Buffer.concat([cipher.update(raw.subarray(28)), cipher.final()]);
				const [blocking, createdAt, id] = JSON.parse(text.toString("utf8"));
				return { blocking, createdAt, id };
			} catch {
				throw new ValidationError("Invalid human attention cursor");
			}
		},
		write({ blocking, createdAt, id }: SessionPosition): SessionAttentionCursor {
			const iv = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			const data = cipher.update(JSON.stringify([blocking, createdAt, id]));
			const end = cipher.final();
			const after = Buffer.concat([iv, cipher.getAuthTag(), data, end]).toString("base64url");
			return { ...cursor, after };
		},
	};
}
