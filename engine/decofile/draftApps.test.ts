import { assertEquals, assertStrictEquals } from "@std/assert";
import { assertSpyCalls, spy } from "@std/testing/mock";
import appBlock from "../../blocks/app.ts";
import { resolversFrom } from "../../blocks/appsUtil.ts";
import { ReleaseResolver } from "../core/mod.ts";
import type { BaseContext, ResolverMap } from "../core/resolver.ts";
import { changedAppKeys, draftAppRuntime } from "./draftApps.ts";
import { fromJSON } from "./fetcher.ts";

const appRuntime = (props: { value: unknown }) => ({
  resolvers: { "my-app/loaders/config.ts": () => props.value },
  resolvables: {},
  manifest: { name: "my-app", baseUrl: "" },
  importMap: { imports: {} },
});
const app = Object.assign(appRuntime, { type: "apps", draftPreview: true });
const unflaggedApp = Object.assign(
  (props: { value: unknown }) => appRuntime(props),
  { type: "apps" },
);
const passthrough = (props: { value: unknown }) => props.value;

const resolvers = {
  "my-app.ts": app,
  "site.ts": unflaggedApp,
  passthrough,
} as unknown as ResolverMap;

Deno.test("an app module exporting draftPreview opts its resolver in", () => {
  const built = resolversFrom(
    {
      name: "site",
      baseUrl: import.meta.url,
      apps: {
        "site/apps/flagged.ts": { default: appRuntime, draftPreview: true },
        "site/apps/plain.ts": { default: appRuntime },
      },
    },
    [appBlock],
  );
  assertEquals(built["site/apps/flagged.ts"].draftPreview, true);
  assertEquals(built["site/apps/plain.ts"].draftPreview, undefined);
});

Deno.test("changedAppKeys picks app blocks whose own props changed", () => {
  assertEquals(
    changedAppKeys({
      published: { "my-app": { __resolveType: "my-app.ts", value: "a" } },
      draft: { "my-app": { __resolveType: "my-app.ts", value: "b" } },
      resolvers,
    }),
    ["my-app"],
  );
});

Deno.test("changedAppKeys picks app blocks whose referenced block changed", () => {
  const app = { __resolveType: "my-app.ts", value: { __resolveType: "order" } };
  assertEquals(
    changedAppKeys({
      published: {
        "my-app": app,
        order: { __resolveType: "passthrough", value: ["S", "M"] },
      },
      draft: {
        "my-app": app,
        order: { __resolveType: "passthrough", value: ["M", "S"] },
      },
      resolvers,
    }),
    ["my-app"],
  );
});

Deno.test("changedAppKeys never picks an app that did not opt in", () => {
  assertEquals(
    changedAppKeys({
      published: { site: { __resolveType: "site.ts", value: "a" } },
      draft: { site: { __resolveType: "site.ts", value: "b" } },
      resolvers,
    }),
    [],
  );
});

Deno.test("changedAppKeys ignores apps the draft leaves alone", () => {
  const app = { __resolveType: "my-app.ts", value: "a" };
  assertEquals(
    changedAppKeys({
      published: {
        "my-app": app,
        page: { __resolveType: "passthrough", value: 1 },
      },
      draft: {
        "my-app": app,
        page: { __resolveType: "passthrough", value: 2 },
      },
      resolvers,
    }),
    [],
  );
});

Deno.test("a draft resolves the app's loaders from its draft props, the base keeps the published ones", async () => {
  const appSpy = spy(app);
  const published = { "my-app": { __resolveType: "my-app.ts", value: "pub" } };
  const draft = { "my-app": { __resolveType: "my-app.ts", value: "draft" } };
  const base = new ReleaseResolver<BaseContext>({
    release: fromJSON(published),
    resolvers: {
      ...resolvers,
      "my-app.ts": Object.assign(appSpy, { type: "apps", draftPreview: true }),
      "my-app/loaders/config.ts": () => "pub",
    } as unknown as ResolverMap,
  });
  const draftResolver = base.with({ release: fromJSON(draft) });
  const options = {
    base,
    draftResolver,
    draft,
    published: () => Promise.resolve(published),
    context: {},
  };

  const runtime = await draftAppRuntime(options);
  const loader = { __resolveType: "my-app/loaders/config.ts" };

  assertEquals(
    await draftResolver.with(runtime!).resolve<string>(loader, {}),
    "draft",
  );
  assertEquals(await base.resolve<string>(loader, {}), "pub");

  assertStrictEquals(await draftAppRuntime(options), runtime);
  assertSpyCalls(appSpy, 1);
});

Deno.test("a draft that changes no app rebuilds nothing", async () => {
  const blocks = { "my-app": { __resolveType: "my-app.ts", value: "pub" } };
  const base = new ReleaseResolver<BaseContext>({
    release: fromJSON(blocks),
    resolvers,
  });
  const draft = structuredClone(blocks);

  assertEquals(
    await draftAppRuntime({
      base,
      draftResolver: base.with({ release: fromJSON(draft) }),
      draft,
      published: () => Promise.resolve(blocks),
      context: {},
    }),
    null,
  );
});

Deno.test("an app that fails to rebuild leaves the others in place and is retried on the next request", async () => {
  const failing = spy(() => Promise.reject(new Error("VTEX down")));
  const published = {
    "my-app": { __resolveType: "my-app.ts", value: "pub" },
    specs: { __resolveType: "specs.ts", value: "pub" },
  };
  const draft = {
    "my-app": { __resolveType: "my-app.ts", value: "draft" },
    specs: { __resolveType: "specs.ts", value: "draft" },
  };
  const base = new ReleaseResolver<BaseContext>({
    release: fromJSON(published),
    resolvers: {
      ...resolvers,
      "specs.ts": Object.assign(failing, { type: "apps", draftPreview: true }),
    } as unknown as ResolverMap,
  });
  const draftResolver = base.with({ release: fromJSON(draft) });
  const options = {
    base,
    draftResolver,
    draft,
    published: () => Promise.resolve(published),
    context: {},
  };

  const runtime = await draftAppRuntime(options);
  assertEquals(
    await draftResolver.with(runtime!).resolve<string>(
      { __resolveType: "my-app/loaders/config.ts" },
      {},
    ),
    "draft",
  );

  await draftAppRuntime(options);
  assertSpyCalls(failing, 2);
});

Deno.test("an app whose adapter fell back to an empty runtime is retried on the next request", async () => {
  const fallback = spy(() => ({
    resolvers: {},
    resolvables: {},
    importMap: null,
    manifest: { name: "", baseUrl: "" },
  }));
  const published = { specs: { __resolveType: "specs.ts", value: "pub" } };
  const draft = { specs: { __resolveType: "specs.ts", value: "draft" } };
  const base = new ReleaseResolver<BaseContext>({
    release: fromJSON(published),
    resolvers: {
      "specs.ts": Object.assign(fallback, { type: "apps", draftPreview: true }),
    } as unknown as ResolverMap,
  });
  const options = {
    base,
    draftResolver: base.with({ release: fromJSON(draft) }),
    draft,
    published: () => Promise.resolve(published),
    context: {},
  };

  assertEquals(await draftAppRuntime(options), null);
  await draftAppRuntime(options);
  assertSpyCalls(fallback, 2);
});
