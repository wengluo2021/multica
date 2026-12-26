import { fileURLToPath } from "node:url";
import { loadRunbooks } from "./runbooks.ts";
import { createKeywordSearch } from "./search-runbooks.ts";

const query = process.argv.slice(2).join(" ");
const books = await loadRunbooks(fileURLToPath(new URL("../../runbooks/", import.meta.url)));
console.log(JSON.stringify(createKeywordSearch(books)({ query }), null, 2));
