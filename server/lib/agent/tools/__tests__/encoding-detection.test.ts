import { expect, test } from "bun:test";
import samples from "../../../../../executor/internal/charset/testdata/detect.json";
import { charsetTables } from "../../../../../scripts/generate-charset-tables";
import { detectEncoding } from "../encoding-core";

const TABLES = `${import.meta.dir}/../../../../../executor/internal/charset/tables_gen.go`;

test("the server and the executor judge encodings alike", () => {
	for (const { sample, dataB64, cut, want } of samples as {
		sample: string;
		dataB64: string;
		cut?: boolean;
		want: string;
	}[])
		expect({ sample, encoding: detectEncoding(Buffer.from(dataB64, "base64"), cut) }).toEqual({
			sample,
			encoding: want,
		});
});

test.skipIf(!Bun.which("gofmt"))(
	"the executor's tables are those of the installed chardet",
	async () => {
		expect(await Bun.file(TABLES).text()).toBe(charsetTables());
	},
);
