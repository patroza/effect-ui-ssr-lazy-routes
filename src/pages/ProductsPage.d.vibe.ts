import { Component, Router } from "@effect/ui";
import { Html } from "@effect/ui/html";
import * as SearchProducts from "../search/queries/SearchProducts.ts";
/**
 * The page with its own Layer: `SearchProducts` calls `SearchRpcs` over the
 * root-provided `RpcClient.Protocol`. `Component.provide` keeps the query and
 * its RPC group inside the Products chunk.
 */
export declare const ProductsPage: Component.Component<"ProductsPage", {
    readonly route: {
        readonly _tag: "Products";
        readonly params: {};
        readonly search: {
            readonly q?: string | undefined;
        };
    };
    readonly locale?: "de" | "en" | undefined;
}, {
    readonly compared: readonly string[];
}, {
    readonly _tag: "ClickedRefresh";
} | {
    readonly _tag: "ToggledCompare";
    readonly id: string;
} | {
    readonly _tag: "UpdatedQuery";
    readonly text: string;
}, never, import("effect/http/HttpClient").HttpClient | Router.PatchSearch | import("effect/rpc/RpcSerialization").RpcSerialization, Html.Elements, {
    readonly results: Component.QueryOne<typeof SearchProducts.SearchProducts>;
}, never>;
