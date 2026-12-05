# Reference material

Durable technical references. They describe recovered interfaces, not necessarily the completeness of the current implementation.

| Document | Contents |
|---|---|
| [Shim manifest](SHIM_MANIFEST.md) | Recovered import/symbol inventory and native ABI hazards |
| [Web input ABI](WEB_INPUT_ABI.md) | Android GameActivity input record layouts, queue ownership and browser bridge contract |
| [Translator bridge adapter](../../wasm_translator/BRIDGE_ADAPTER.md) | PLT/GOT map generation and host adapter integration notes |
| [JNI translation notes](../../wasm_translator/JNI_FULL_NOTES.md) | JNI_OnLoad translation and validation notes |

Before implementation, confirm that the referenced code path and tests still exist. When a reference changes, update its evidence boundary and the current architecture/roadmap if needed.
