import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { fromEditorBlocks, toEditorBlocks } from "../src/blocks";
import { runTool, toolLabel, TOOLS } from "../src/lib/assistantTools";
import { planSave, snapshotOf, toMarkdown, type BlockRow, type DocBlock } from "../src/lib/bookModel";
import { newId, parseTypeId, prefixOf } from "../src/lib/ids";
import {
  clampImageWidth,
  detectImageType,
  imageToMarkdown,
  isAcceptedImageFile,
  MAX_IMAGE_MB,
  positivePixelDim,
} from "../src/lib/imageModel";
import { parseJson } from "../src/lib/schemas";

const SPEC = join(import.meta.dir, "..", ".spec", "book", "blocks", "image.json");

describe("image block model", () => {
  // Spec: IMG-3
  test("MAX_IMAGE_MB matches `image.max-file-size` in the spec", () => {
    const parsed = z
      .object({ values: z.array(z.object({ id: z.string(), value: z.unknown() })) })
      .parse(parseJson(readFileSync(SPEC, "utf8")));
    expect(MAX_IMAGE_MB).toBe(parsed.values.find((v) => v.id === "image.max-file-size")?.value);
  });

  // Spec: IMG-2
  test("block_images ids carry the `img` TypeID prefix", () => {
    const id = newId("block_images");
    expect(prefixOf(id)).toBe("img");
    expect(parseTypeId(id)?.prefix).toBe("img");
  });

  // Spec: IMG-3
  test("detectImageType identifies PNG, JPEG, GIF, WebP, and AVIF and rejects SVG/text", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(detectImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]))).toBe("image/png");
    expect(detectImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBe("image/jpeg");
    expect(detectImageType(enc("GIF87a\x01\x00"))).toBe("image/gif");
    expect(detectImageType(enc("GIF89a\x01\x00"))).toBe("image/gif");
    expect(detectImageType(enc("RIFF\x24\x00\x00\x00WEBP"))).toBe("image/webp");
    expect(detectImageType(new Uint8Array([0, 0, 0, 20, ...enc("ftypavif"), 0, 0, 0, 0]))).toBe("image/avif");
    expect(detectImageType(new Uint8Array([0, 0, 0, 24, ...enc("ftypmif1"), 0, 0, 0, 0, ...enc("avif")]))).toBe("image/avif");

    expect(detectImageType(enc('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(detectImageType(enc("%PDF-1.7"))).toBeNull();
    expect(detectImageType(enc("hello"))).toBeNull();
    expect(detectImageType(new Uint8Array())).toBeNull();
  });

  // Spec: IMG-3
  test("isAcceptedImageFile allows raster image types and rejects SVG", () => {
    expect(isAcceptedImageFile({ type: "image/png", name: "shot.png" })).toBe(true);
    expect(isAcceptedImageFile({ type: "image/jpeg", name: "photo.jpg" })).toBe(true);
    expect(isAcceptedImageFile({ type: "image/webp", name: "fig.webp" })).toBe(true);
    expect(isAcceptedImageFile({ type: "", name: "diagram.avif" })).toBe(true);
    expect(isAcceptedImageFile({ type: "image/svg+xml", name: "vector.svg" })).toBe(false);
    expect(isAcceptedImageFile({ type: "", name: "vector.svg" })).toBe(false);
    expect(isAcceptedImageFile({ type: "application/pdf", name: "paper.pdf" })).toBe(false);
  });

  // Spec: IMG-1
  test("clampImageWidth keeps 0 for auto and clamps positive widths to 20..100", () => {
    expect(clampImageWidth(0)).toBe(0);
    expect(clampImageWidth(-10)).toBe(0);
    expect(clampImageWidth(undefined)).toBe(0);
    expect(clampImageWidth(NaN)).toBe(0);
    expect(clampImageWidth(5)).toBe(20);
    expect(clampImageWidth(64.6)).toBe(65);
    expect(clampImageWidth(150)).toBe(100);
    expect(positivePixelDim(800.4)).toBe(800);
    expect(positivePixelDim(-5)).toBe(0);
  });

  // Spec: IMG-1, IMG-2
  test("image block round-trips cleanly between storage and editor with zero spurious saves", () => {
    const pageId = newId("blocks");
    const blockId = newId("blocks");
    const imageId = newId("block_images");
    const stored: DocBlock = {
      id: blockId,
      type: "image",
      props: {
        imageId,
        caption: "Commutative diagram",
        width: 72,
        naturalWidth: 1200,
        naturalHeight: 800,
      },
      content: [],
      children: [],
    };
    const row: BlockRow = {
      id: blockId,
      type: "image",
      parentId: pageId,
      position: "a0",
      props: JSON.stringify(stored.props),
      content: "[]",
      createdAt: "2026-12-12T00:00:00Z",
      updatedAt: "2026-12-12T00:00:00Z",
      deletedAt: null,
    };

    const editorBlocks = toEditorBlocks([stored]);
    expect(editorBlocks).toHaveLength(1);
    expect(editorBlocks[0]?.type).toBe("imageBlock");

    const back = fromEditorBlocks(
      editorBlocks.map((b) => ({
        id: b.id ?? "",
        type: b.type ?? "imageBlock",
        props: b.props ?? {},
        content: [],
        children: [],
      })),
    );
    expect(back).toEqual([stored]);

    const snap = snapshotOf(pageId, [row]);
    const plan = planSave(pageId, snap, back);
    expect(plan.writes).toEqual([]);
    expect(plan.removed).toEqual([]);
  });

  // Spec: IMG-1, ATL-13
  test("toMarkdown formats populated and empty image blocks with block ids", () => {
    const blockId = "blk_01h455vb4pex5vsknk084sn02q";
    const imageId = "img_01h455vb4pex5vsknk084sn02q";
    expect(imageToMarkdown(blockId, imageId, "Figure 1: Architecture")).toBe(
      `![Figure 1: Architecture](image:${blockId})`,
    );
    expect(imageToMarkdown(blockId, imageId, "")).toBe(`![Image](image:${blockId})`);
    expect(imageToMarkdown(blockId, "", "")).toBe("[Empty image]");
    expect(imageToMarkdown(blockId, "", "Draft")).toBe("[Empty image: Draft]");

    const md = toMarkdown(
      [
        {
          id: blockId,
          type: "image",
          props: { imageId, caption: "Key sketch", width: 0, naturalWidth: 400, naturalHeight: 300 },
          content: [],
          children: [],
        },
      ],
      (id) => id,
    );
    expect(md).toBe(`![Key sketch](image:${blockId})`);
  });
});

describe("assistant view_image tool", () => {
  const scope = {
    currentPageId: "blk_page_1",
    pageIds: new Set(["blk_page_1"]),
    blockIds: new Set<string>(),
    libraryItemIds: new Set<string>(),
  };

  // Spec: ATL-13
  test("view_image is registered with a readable label", () => {
    expect(TOOLS.some((t) => t.name === "view_image")).toBe(true);
    expect(toolLabel("view_image")).toBe("an image");
  });

  // Spec: ATL-1, ATL-7, ATL-13
  test("attaches an image when in scope and model sees images", async () => {
    const res = await runTool(
      "view_image",
      { block_id: "blk_img_1" },
      {
        canSeeImages: true,
        scope,
        deps: {
          readBlockImage: async () => ({
            pageId: "blk_page_1",
            imageId: "img_1",
            caption: "Whiteboard notes",
            image: "data:image/png;base64,iVBORw0KGgo=",
          }),
        },
      },
    );
    expect(res.image).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(res.imageCaption).toContain("Whiteboard notes");
    expect(res.content).toContain("Whiteboard notes");
    expect(res.content).toContain('"image_id": "img_1"');
  });

  // Spec: ATL-1, ATL-13
  test("blocks access to image blocks outside the chat scope", async () => {
    const res = await runTool(
      "view_image",
      { block_id: "blk_img_other" },
      {
        canSeeImages: true,
        scope,
        deps: {
          readBlockImage: async () => ({
            pageId: "blk_other_page",
            imageId: "img_2",
            caption: "Private",
            image: "data:image/png;base64,AAAA",
          }),
        },
      },
    );
    expect(res.image).toBeUndefined();
    expect(res.content).toContain("Access denied");
  });

  // Spec: ATL-7, ATL-13
  test("leaves out the image when the model cannot read images", async () => {
    let askedIncludeImage: boolean | undefined;
    const res = await runTool(
      "view_image",
      { block_id: "blk_img_1" },
      {
        canSeeImages: false,
        scope,
        deps: {
          readBlockImage: async (_id, opts) => {
            askedIncludeImage = opts?.includeImage;
            return {
              pageId: "blk_page_1",
              imageId: "img_1",
              caption: "Diagram",
              image: null,
            };
          },
        },
      },
    );
    expect(askedIncludeImage).toBe(false);
    expect(res.image).toBeUndefined();
    expect(res.content).toContain("can't read images");
  });
});
