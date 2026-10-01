import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	extForMime,
	mimeForExt,
	resolveEffectiveConfig,
	resolveGenerationReferences,
	resolveGenParams,
	sniffImageExt,
} from "../internal.ts";

describe("resolveGenParams", () => {
	it("resolves APIMart gpt-image-2 valid params", () => {
		const res = resolveGenParams("gpt-image-2", "16:9", "2k", undefined, undefined, undefined, undefined, "async-task");
		assert.equal(res.size, "16:9");
		assert.equal(res.resolution, "2k");
		assert.equal(res.adjustments.length, 0);
	});

	it("falls back to default ratio/resolution when invalid for gpt-image-2", () => {
		const res = resolveGenParams("gpt-image-2", "99:99", "8k", undefined, undefined, undefined, undefined, "async-task");
		assert.equal(res.size, "auto"); // first ratio
		assert.equal(res.resolution, "1k"); // first resolution
		assert.equal(res.adjustments.length, 2);
	});

	it("supports laozhang gpt-image-2-vip sync pixel sizes", () => {
		const res = resolveGenParams("gpt-image-2-vip", "2048x2048", undefined, "high", undefined, undefined, undefined, "sync");
		assert.equal(res.size, "2048x2048");
		assert.equal(res.quality, "high");
		assert.equal(res.resolution, undefined);
		assert.equal(res.adjustments.length, 0);
	});
});

describe("resolveEffectiveConfig", () => {
	it("respects session custom entry with legacy vision-proxy-config type", () => {
		const entries = [
			{
				type: "custom",
				customType: "vision-proxy-config",
				data: {
					genEnabled: "on",
					genProvider: "apimart",
					genModelId: "gpt-image-2",
					genSize: "16:9",
					genResolution: "2k",
				},
			},
		];
		const config = resolveEffectiveConfig(entries, "/tmp");
		assert.equal(config.genEnabled, "on");
		assert.equal(config.genProvider, "apimart");
		assert.equal(config.genModelId, "gpt-image-2");
		assert.equal(config.genSize, "16:9");
		assert.equal(config.genResolution, "2k");
	});

	it("respects session custom entry with new image-generation-config type", () => {
		const entries = [
			{
				type: "custom",
				customType: "image-generation-config",
				data: {
					genEnabled: "on",
					genProvider: "laozhang",
					genModelId: "gpt-image-2-vip",
				},
			},
		];
		const config = resolveEffectiveConfig(entries, "/tmp");
		assert.equal(config.genEnabled, "on");
		assert.equal(config.genProvider, "laozhang");
		assert.equal(config.genModelId, "gpt-image-2-vip");
		assert.equal(config.genBackend, "sync");
	});

	it("defaults genEnabled to off when missing", () => {
		const config = resolveEffectiveConfig([], "/tmp");
		assert.equal(config.genEnabled, "off");
	});
});

describe("resolveGenerationReferences", () => {
	const img1 = { data: "abc", mimeType: "image/png" };
	const img2 = { data: "def", mimeType: "image/jpeg" };

	it("returns empty when mode is none", () => {
		const res = resolveGenerationReferences("generate", "none", undefined, [img1], []);
		assert.equal(res.images.length, 0);
		assert.equal(res.source, "none");
	});

	it("selects all current turn images for edit or all_current", () => {
		const res = resolveGenerationReferences("edit", "all_current", undefined, [img1, img2], []);
		assert.equal(res.images.length, 2);
		assert.equal(res.source, "current_turn");
	});

	it("selects specific index for selected_current", () => {
		const res = resolveGenerationReferences("generate", "selected_current", [1], [img1, img2], []);
		assert.equal(res.images.length, 1);
		assert.equal(res.images[0].image.data, "def");
		assert.equal(res.source, "current_turn");
	});
});

describe("mime & extension helpers", () => {
	it("maps extensions and mimes correctly", () => {
		assert.equal(extForMime("image/jpeg"), ".jpg");
		assert.equal(extForMime("image/png"), ".png");
		assert.equal(mimeForExt(".jpg"), "image/jpeg");
		assert.equal(mimeForExt(".png"), "image/png");
	});

	it("sniffs png signatures", () => {
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		assert.equal(sniffImageExt(png), ".png");
		const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
		assert.equal(sniffImageExt(jpg), ".jpg");
	});
});
