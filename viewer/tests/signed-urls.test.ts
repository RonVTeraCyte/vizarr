import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createSourceData } from "../src/io";
import type { OnClickData } from "../src/state";
import { joinUrlPath } from "../src/utils";
import { startFixtureServer } from "./fixture-server";

/**
 * Data behind a signed url -- an Azure SAS, an S3 presigned url -- only opens when every
 * request carries the signature in its query string, unchanged. zarrita's FetchStore
 * already does that for each key it reads; these tests cover the places where the viewer
 * builds a url of its own (a label image, a well drilled into from a plate), which must
 * keep the signature too.
 *
 * Shaped like an Azure SAS on purpose: percent-encoded characters in the signature and
 * the expiry are what a re-serialised query is most likely to get wrong.
 */
const SIGNATURE = "sv=2025-11-05&sr=d&sp=rl&se=2026-12-16T13%3A13%3A11Z&sig=ab%2Bcd%2Fef%3D";

describe("joinUrlPath", () => {
  test("joins like `join` when there is no query", () => {
    expect(joinUrlPath("https://host/plate.zarr", "A", "1")).toBe("https://host/plate.zarr/A/1");
    expect(joinUrlPath("https://host/plate.zarr/", "/A/", "1/")).toBe("https://host/plate.zarr/A/1");
  });

  test("puts the segments before the query string, and leaves the query byte for byte", () => {
    expect(joinUrlPath(`https://host/plate.zarr?${SIGNATURE}`, "A", "1")).toBe(
      `https://host/plate.zarr/A/1?${SIGNATURE}`,
    );
    expect(joinUrlPath(`https://host/plate.zarr/?${SIGNATURE}`, "A/1/0")).toBe(
      `https://host/plate.zarr/A/1/0?${SIGNATURE}`,
    );
  });

  test("keeps a fragment at the end as well", () => {
    expect(joinUrlPath("https://host/plate.zarr?a=1#view", "A")).toBe("https://host/plate.zarr/A?a=1#view");
    expect(joinUrlPath("https://host/plate.zarr#view", "A")).toBe("https://host/plate.zarr/A#view");
  });

  test("skips undefined segments", () => {
    expect(joinUrlPath(`https://host/plate.zarr?${SIGNATURE}`, undefined, "A")).toBe(
      `https://host/plate.zarr/A?${SIGNATURE}`,
    );
  });

  test("leaves a path that is not an absolute url to `join`", () => {
    expect(joinUrlPath("data/plate.zarr", "A", "1")).toBe("data/plate.zarr/A/1");
  });
});

describe("a server that requires a signature", () => {
  let origin: string;
  let stop: () => Promise<void>;

  beforeAll(async () => {
    const server = await startFixtureServer({ requiredQuery: SIGNATURE });
    origin = server.url;
    stop = server.close;
  });

  afterAll(async () => {
    await stop();
  });

  test("refuses a request without the signature, so the tests below mean something", async () => {
    const unsigned = await fetch(`${origin}/image-labels-v04.zarr/.zattrs`);
    expect(unsigned.status).toBe(403);
    const signed = await fetch(`${origin}/image-labels-v04.zarr/.zattrs?${SIGNATURE}`);
    expect(signed.status).toBe(200);
  });

  test("an image's label image is read through the signed url", async () => {
    const [source] = await createSourceData({ source: `${origin}/image-labels-v04.zarr?${SIGNATURE}` });

    expect(source.labels).toHaveLength(1);
    const [label] = source.labels ?? [];
    expect(label.name).toBe("cells");
    expect(label.colors?.map((color) => color.labelValue)).toEqual([1, 2]);

    const { data, width } = await label.loader[0].getRaster({ selection: [0, 0, 0] });
    // Top-left quarter is object 1, bottom-right is object 2, as the fixture wrote them.
    expect(data[0]).toBe(1);
    expect(data[data.length - 1]).toBe(2);
    expect(data[width - 1]).toBe(0);
  });

  test("drilling into a well from a plate keeps the signature, and the well opens", async () => {
    const [plate] = await createSourceData({ source: `${origin}/plate-v04.zarr?${SIGNATURE}` });

    // A/1 holds two fields, so it opens as a well to choose between them.
    const wellUrl = plate.resolveCellSource?.({ row: 0, column: 0 });
    expect(wellUrl).toBe(`${origin}/plate-v04.zarr/A/1?${SIGNATURE}`);

    const [well] = await createSourceData({ source: wellUrl as string });
    expect(well.loaders?.map((loader) => loader.name)).toEqual(["0", "1"]);
  });

  test("a well with a single field opens that field directly, keeping the signature", async () => {
    const [plate] = await createSourceData({ source: `${origin}/plate-v04.zarr?${SIGNATURE}` });

    // A/2 holds one field: a well view of it would be one more click with nothing to choose.
    const fieldUrl = plate.resolveCellSource?.({ row: 0, column: 1 });
    expect(fieldUrl).toBe(`${origin}/plate-v04.zarr/A/2/0?${SIGNATURE}`);

    const [field] = await createSourceData({ source: fieldUrl as string });
    expect(field.loader[0].shape).toEqual([1, 1, 1, 16, 16]);
    // An image, not a grid of one.
    expect(field.loaders).toBeUndefined();
  });

  test("drilling into a field from a well keeps the signature, and the field opens", async () => {
    const [well] = await createSourceData({ source: `${origin}/plate-v04.zarr/A/1?${SIGNATURE}` });

    const fieldUrl = well.resolveCellSource?.({ row: 0, column: 1 });
    expect(fieldUrl).toBe(`${origin}/plate-v04.zarr/A/1/1?${SIGNATURE}`);

    const [field] = await createSourceData({ source: fieldUrl as string });
    expect(field.loader[0].shape).toEqual([1, 1, 1, 16, 16]);
  });

  test("a host's click handler is handed the signed url of the well clicked", async () => {
    let clicked: string | undefined;
    const [plate] = await createSourceData({
      source: `${origin}/plate-v04.zarr?${SIGNATURE}`,
      // The config types its handler loosely; the plate hands it an OnClickData.
      onClick: (info: unknown) => {
        const { imageSource } = info as OnClickData;
        clicked = typeof imageSource === "string" ? imageSource : undefined;
      },
    });

    plate.onClick?.({ gridCoord: { row: 1, column: 0 } } as OnClickData);
    expect(clicked).toBe(`${origin}/plate-v04.zarr/B/1?${SIGNATURE}`);
  });
});
