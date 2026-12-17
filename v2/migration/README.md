# M1 inventory rehearsal

Run `node --import tsx --test v2/migration/*.test.ts` from the repository root.
Use only trusted, disposable v1 stores and ordinary Git clones created for the
test under the system temporary directory. The path checks catch mistakes.
They do not sandbox Git or protect against concurrent filesystem changes.

Supply the frozen remote tip or its local bare repository, all known replicas,
and their local alias and evidence paths. Include offline former writers.
A clean inventory describes the supplied fixtures only. An empty blocker list
does not prove that every replica was discovered or authorise cutover.

The inventory classifies archives and resolves references without importing
records. It leaves the live store, writer permissions and v2 authority unchanged.
