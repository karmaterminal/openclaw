# cand7 composite evidence

## Named refs (before candidate evidence)

| Category | Named ref | Full SHA | Local / tracking / server |
| --- | --- | --- | --- |
| Product/base | `codeagent/j13-final3` | `1320e3400d745e0d89a9871b377d117ddd3e8295` | Equal / equal / equal (`origin/codeagent/j13-final3`) |
| Safe lane | `codeagent/cand7-composite` | `3e9eaa8b66a03fe7aa84c2eefcea3e35065c6367` | Equal / equal / equal (verified with `git ls-remote origin`) |
| CI/workflow | N/A | N/A | N/A; workorder forbids Mode-B and requests light local CI |
| Presentation | N/A | N/A | N/A; workorder forbids presentation push and PR |
| Docs/proof | N/A | N/A | Local `output.md` only; no separate ref |
| Old composite source | `codeagent/cont-composite-cand6-1604` | `1e668d431b833fd67d99bd6aa85922b758e330bb` | Equal / equal / equal (`origin/codeagent/cont-composite-cand6-1604`) |

The workorder names `codeagent/cont-composite-cand7` for work, but the standing dispatch contract explicitly requires pushes to `codeagent/cand7-composite`, which is the checked-out branch. This lane uses the latter.

## Delta disposition
Disposition: old delta 182 ported, 1 ported via successor, 6 already in absorbed line, 1 dropped; assembly-only 33 already in absorbed line, 1 dropped. The explicit-base three-way port applies the **net tree** of `56ecbf6e..1e668d43` to `1320e340`; intermediate commits that a later old-composite commit superseded are represented by that later endpoint.
Old-composite range: 190 commits. Assembly-only range after the old upstream merge: 34 commits. `git cherry` found no patch-identical old non-merge commit on the pure base; “already” below means the pure line has the behavior through a different commit.
| Origin | Commit | Disposition | Subject / evidence |
| --- | --- | --- | --- |
| Old delta | `79cdc6cfd6330802d6c1a2fc63139e54c0e5925b` | Ported | test(agents): pin the two prompt chokepoints' bytes at cont-v9 (#1001 phase 1); net old endpoint `1e668d43` applied to lane |
| Old delta | `fae0d60c366784d3504a5e06d81bc9ec9947195b` | Ported | wip(agents): sovereign prompt loader core, CLI and off switch; net old endpoint `1e668d43` applied to lane |
| Old delta | `732e9cf7ebc0e6054da6f369581f09c734433bd6` | Ported | test(agents): sovereign loader codes, snapshot printing, off switch and CLI; net old endpoint `1e668d43` applied to lane |
| Old delta | `8ee79ee166c1846b58dfc48ef5dded6a5eb1c6a0` | Ported | feat(config): per-agent sovereignPrompts.mode with help, docs and the sovereign CLI page; net old endpoint `1e668d43` applied to lane |
| Old delta | `37d9136eb20c236a8be7c8aa3897e03c4afd0f6e` | Ported | test(agents): lint-clean sovereign tests and their test-line allocation; net old endpoint `1e668d43` applied to lane |
| Old delta | `2e615ea6c170d3a3d3ffd4c379576be4459d3b24` | Ported | refactor(agents): one guard per sovereign loader check; net old endpoint `1e668d43` applied to lane |
| Old delta | `263606dff54ce43d91c3b4b149770390121d7efc` | Ported | refactor(agents): simplify the sovereign slot registry and loader helpers; net old endpoint `1e668d43` applied to lane |
| Old delta | `413839b4fa9683d4944e7472494a15bd098c494e` | Ported | fix(agents): close sovereign review gaps (empty --generation, reserved matchers, close errors); net old endpoint `1e668d43` applied to lane |
| Old delta | `e13cae256992bbc7abe0dda79ec32ae400d14b11` | Ported | test(agents): keep the sovereign fixture helper lint- and knip-clean; net old endpoint `1e668d43` applied to lane |
| Old delta | `1a4254847d5eb2e454e68652df471b23f3bd3097` | Ported | fix(config): refuse sovereignPrompts.mode "enforce" until the wiring slice; net old endpoint `1e668d43` applied to lane |
| Old delta | `562315ec8470205b86528d04c1f83ed931befed0` | Ported | fix(config): keep the accepted sovereign mode an enum; type the loader entry; net old endpoint `1e668d43` applied to lane |
| Old delta | `02f760b852fe4eacfb9a66c7edeb2aa7ba3053b9` | Ported | test(config): allocate the real-config enforce refusal tests; net old endpoint `1e668d43` applied to lane |
| Old delta | `cc82b2fd7b25aadc87cbb5123ee70c6405bc81d7` | Ported | refactor(agents): one comment for the loader's wider mode; drop unfailable asserts; net old endpoint `1e668d43` applied to lane |
| Old delta | `1e3a7b60965529fb2a86d15daed1b371819a976b` | Ported | test(agents): keep the enforce row's root-leak proof; name the CLI row honestly; net old endpoint `1e668d43` applied to lane |
| Old delta | `61a52ed85a1f51f6a0b99d71925a79b6bb680660` | Ported | Merge pull request #1556: refuse sovereignPrompts.mode enforce until the wiring slice; net old endpoint `1e668d43` applied to lane |
| Old delta | `51bf12c9d4e875aa7e40464711cfc16807b7cf0c` | Ported | Merge pull request #1555 from karmaterminal/codeagent/1321-loader-phase-a1; net old endpoint `1e668d43` applied to lane |
| Old delta | `68520da198f473508a4c982fa6abbce9a207a418` | Ported | Merge frond/1321-sovereign-loader (51bf12c9d4) onto fleet ab5a30ea79; net old endpoint `1e668d43` applied to lane |
| Old delta | `24934ae623af0063c2e907cc6e18136ad7ace1ed` | Ported | Merge the #1321 sovereign-prompt loader line (68520da1) into cont-v9-1001; net old endpoint `1e668d43` applied to lane |
| Old delta | `adf33dc44c37c39e924c84253991caed81939e23` | Ported | feat(agents): wire sovereign prompts into prompt building (phase A, WIP); net old endpoint `1e668d43` applied to lane |
| Old delta | `987cde1c7c86352d7dedc0fa8544ed29f6a0ccbe` | Ported | test(agents): sovereign process registry, refusal paths, slots and the enforce switch; net old endpoint `1e668d43` applied to lane |
| Old delta | `1306d5c62865ac6a1e546280419c22769ba83a4b` | Ported | test(agents): sovereign slots in both prompt renderers; net old endpoint `1e668d43` applied to lane |
| Old delta | `670b454eb2fd8757dfef9f43df820ddf2f14cfc7` | Ported | test(agents): exact-route proof for the embedded OpenClaw route; net old endpoint `1e668d43` applied to lane |
| Old delta | `0a694b5e8406ad2a669475b2acee69034a12c55a` | Ported | test(codex): exact-route proof for Codex baseInstructions; net old endpoint `1e668d43` applied to lane |
| Old delta | `798021e4b26c55ff8dbd0fb0df88c34d5574a663` | Ported | test(agents): sovereign echo surfaces hold markers, never text; net old endpoint `1e668d43` applied to lane |
| Old delta | `95637e7b0b4f68ad31ea09d6b1a1f49fd899c5dc` | Ported | test(agents): sovereign_override_denied at every replacement site; net old endpoint `1e668d43` applied to lane |
| Old delta | `05be80e2c96868eeb00218ea32b8ff570b051751` | Ported | test(gateway): sovereign reload is restart-only; start loads and reports; net old endpoint `1e668d43` applied to lane |
| Old delta | `f2137379cbfbd8ba14579d959e64b055c597d66b` | Ported | test(agents): sovereign route admission at each dispatch point; net old endpoint `1e668d43` applied to lane |
| Old delta | `bec47ec1642d69e670b11b8e6723d6c8bc657bb5` | Ported | test(agents): sovereign agents never pin or replay a prompt checkpoint; net old endpoint `1e668d43` applied to lane |
| Old delta | `4c212e047e9cb88d17ba75a44d92cc6456c6f656` | Ported | refactor(agents): positional sovereign override assertion; no map spread; net old endpoint `1e668d43` applied to lane |
| Old delta | `7dd38c26f0e97ef0b4584c3e828d44a18cc51342` | Ported | docs(cli): sovereign enforce, slots, routes, run-time codes and receipts; net old endpoint `1e668d43` applied to lane |
| Old delta | `ae58f97ca1b819c006a7b29342eecd3ad75a8ea0` | Ported | refactor(agents): simplify the sovereign runtime and its tests; net old endpoint `1e668d43` applied to lane |
| Old delta | `de6c570a98b11baaea43fbe1e969064033283fa1` | Ported | fix(agents): check sovereign spans after the compaction prompt transform; net old endpoint `1e668d43` applied to lane |
| Old delta | `282f409d6a362b4d2e603198c98ae9206c6bdf19` | Ported | fix(agents): refuse harness side questions for sovereign prompt agents; net old endpoint `1e668d43` applied to lane |
| Old delta | `763c579661cd1932e0658504bad6a81ccc51a57a` | Ported | fix(agents): sovereign personal-user line in harness workspace framing; net old endpoint `1e668d43` applied to lane |
| Old delta | `7ebdd6e09a1a39d4bb9df10304dabe65e0bb7448` | Ported | fix(logging): redact sovereign spans inside class instances and shared refs; net old endpoint `1e668d43` applied to lane |
| Old delta | `53651acbeff1e7b9f3cc7d7d39456b040d3db473` | Ported | fix(agents): check the CLI route on the agent the prompt renders for; net old endpoint `1e668d43` applied to lane |
| Old delta | `46218686260195308493b263ce1e4764a0ddca4c` | Ported | docs(cli): sovereign side-question refusal and Codex workspace framing; net old endpoint `1e668d43` applied to lane |
| Old delta | `db662b6391a973aa063edca5ac20225b81ac48bd` | Ported | test(agents): scope the sovereign sentinel file check to the fixture's own dirs; net old endpoint `1e668d43` applied to lane |
| Old delta | `123506662aafc82d7b1f86dc0ac735e135115d2d` | Ported | fix(agents): decide agentless sovereign checks by the resolved agent; refuse a crashing load per agent; net old endpoint `1e668d43` applied to lane |
| Old delta | `202b32433c5b4a26145c262ba78a80eed35f4a76` | Ported | fix(cli): refuse local model runs that would send stock identity text for a sovereign agent; net old endpoint `1e668d43` applied to lane |
| Old delta | `2a03f2241235059b24034452cdfbd1713701e2e1` | Ported | fix(agents): hand session extensions sovereign spans as markers; net old endpoint `1e668d43` applied to lane |
| Old delta | `27a8416bd7fdea74b18f2f3aa19db88a28ef14e4` | Ported | test(agents): pin sovereign prompts off to the stock bytes in both builders; net old endpoint `1e668d43` applied to lane |
| Old delta | `e9ef6fb8162f42f1a1f164e532005076d400a911` | Ported | docs(cli): sovereign agentless resolution, local model-run refusal, extension redaction; net old endpoint `1e668d43` applied to lane |
| Old delta | `e5fa25d0f4b885cc24d81b6f3198a8cc795a6e03` | Ported | style(agents): drop a no-op Boolean and an unbound method reference; net old endpoint `1e668d43` applied to lane |
| Old delta | `ba37796065be54d82786b891394f5e942968bdb2` | Ported | fix(agents): never render an enforce owner's text for a call that names no agent; net old endpoint `1e668d43` applied to lane |
| Old delta | `5a9f424db54d6ab7f5bf8dc175fc32ca28316c11` | Ported | fix(cli): report an unexpected sovereign load failure as io_error; net old endpoint `1e668d43` applied to lane |
| Old delta | `abdd17ae1eb150646801dcb3b00ac17f416365f0` | Ported | fix(agents): refuse an agentless sovereign render or check while any agent is enforce; net old endpoint `1e668d43` applied to lane |
| Old delta | `4625542f2d73c0502c7129008fbad618811eae1b` | Ported | docs(cli): sovereign calls that name no agent refuse while an agent is enforce; net old endpoint `1e668d43` applied to lane |
| Old delta | `e7e34f8475041c68c54b9ade314960a239d4b842` | Ported | test(agents): fail the agentless two-enforce render pin as an assertion; net old endpoint `1e668d43` applied to lane |
| Old delta | `5b0a250fee90950e227bd97691d05625be6cc49c` | Ported | test(agents): fold the no-sovereign-agent check into the latched restart step; net old endpoint `1e668d43` applied to lane |
| Old delta | `f741f3def41e256bd331efc3ee12dc8566d7eb0f` | Ported | test(agents): pin the current-config half of the agentless refusal; net old endpoint `1e668d43` applied to lane |
| Old delta | `1915f4f4fddd7495e72a638e1af80d0aedd2a958` | Ported | feat(agents): check sovereign spans in the settled provider request; net old endpoint `1e668d43` applied to lane |
| Old delta | `035314c3cc0febae720297fd45c9509d79909f78` | Ported | test(agents): prove the provider request check on every built-in API builder; net old endpoint `1e668d43` applied to lane |
| Old delta | `3fe7c481fd08bcee2d2e953b9afb2cace7d7ea95` | Ported | fix(agents): log every provider request refusal; keep the reader private; net old endpoint `1e668d43` applied to lane |
| Old delta | `4bafa8db68a942a9fb7cbbb6df9bcb758b5535cd` | Ported | test(agents): pin sovereign handoff checks, receipts and declared boundaries (red); net old endpoint `1e668d43` applied to lane |
| Old delta | `394ca3546dcaf68d64d3b7fc7d38d3d19b0d84a6` | Ported | feat(agents): check sovereign spans at Codex app-server handoffs; record executed results; net old endpoint `1e668d43` applied to lane |
| Old delta | `500d941c68a3ad7d29859311ce280caadcc3ef25` | Ported | feat(codex): check the supervised start; refuse bound and worker-hosted enforce runs; report the receipt; net old endpoint `1e668d43` applied to lane |
| Old delta | `fb29b2e5a13778965649933e236bf4cb6d5cbceb` | Ported | docs(cli): sovereign handoff checks, receipts and declared boundaries; fit line caps; net old endpoint `1e668d43` applied to lane |
| Old delta | `2e58793fa9a2d6b44483374ade18777763f77b5e` | Ported | fix(codex): refuse a bound enforce conversation inside its turn reservation; net old endpoint `1e668d43` applied to lane |
| Old delta | `686db5d8c9a3cce6c56336dee332ce39faea7e9c` | Ported | test(codex): refuse a policy refresh that lost the span behind an authored base; net old endpoint `1e668d43` applied to lane |
| Old delta | `f3b1d3e23d11610f292628d953e03f54a6f08e68` | Ported | fix(codex): vouch for a reused thread by the checked handoff that loaded it; net old endpoint `1e668d43` applied to lane |
| Old delta | `fc995be41f2e959351135256bb599e5ec1ec54dc` | Ported | style(codex): keep warm reuse under the line cap; net old endpoint `1e668d43` applied to lane |
| Old delta | `c6e229d77e93191b87fc912d08a6869b1c3c4d4c` | Ported | fix(codex): refuse the settled-turn finalizer for a sovereign agent before any handoff; net old endpoint `1e668d43` applied to lane |
| Old delta | `f259b505da57ebbef775a5dee5f5bfdd43d35716` | Ported | test(codex): pin that an ignored resume override never earns handoff-verified; net old endpoint `1e668d43` applied to lane |
| Old delta | `243af8b790a9f88c7b9d2addf98e0e04cf7e6441` | Ported | docs(cli): sovereign finalizer refusal and the resume credit Codex can ignore; net old endpoint `1e668d43` applied to lane |
| Old delta | `cd0eddd60a84eb72cddb280e9715c77f023f7b25` | Ported | docs(cli): a refused finalizer turn ends incomplete; the notice follows host policy; net old endpoint `1e668d43` applied to lane |
| Old delta | `e46e10538a9e1bf1a86a8abd5cff296144bc2ccc` | Ported | fix(agents): one core admission refuses every settled-turn finalizer for a sovereign agent; net old endpoint `1e668d43` applied to lane |
| Old delta | `9ab202410465069da7077a961e61596c1a717146` | Ported | fix(codex): refuse an enforce resume on an app-server other clients can reach; net old endpoint `1e668d43` applied to lane |
| Old delta | `1c981a5111e22a98e0362138907c6eba0d1474a2` | Ported | docs(cli): every runtime's settled-turn finalizer refuses; shared-server resume refuses; net old endpoint `1e668d43` applied to lane |
| Old delta | `73dad7890e69bc69999be28b667b386e0822a87d` | Ported | refactor(codex): keep the shared-server resume refusal in the sovereign handoff module; net old endpoint `1e668d43` applied to lane |
| Old delta | `e50c9c1c3c73c97bc0aecafd64fc1189b1915a37` | Ported | test(agents): allocate the finalizer admission pins; mark the runner mock isolated; net old endpoint `1e668d43` applied to lane |
| Old delta | `240848ef990e4aa6221b154a3c26ff1d679ceb6d` | Ported | docs(cli): a shared-server resume refuses before the thread is read; name the stdio edge; net old endpoint `1e668d43` applied to lane |
| Old delta | `249f4ad8ad1cd27b3d14c8bd14e807cdd7cf98aa` | Ported | fix(agents): check the sovereign request a transport sends, from its own carrier; net old endpoint `1e668d43` applied to lane |
| Old delta | `3cff94d01a4b2bc10093f7ffea7243d91ba4d39d` | Ported | fix(codex): admit an enforce agent's handoffs only to an app-server it owns; net old endpoint `1e668d43` applied to lane |
| Old delta | `096cc17c4c5d76c032b35af04e56b6dfb650a9ac` | Ported | test(agents): forbid the refused fixture's own root, not the shared temp root; net old endpoint `1e668d43` applied to lane |
| Old delta | `7fb804ed8e5ca754794892c7f2ec26d448736ec8` | Ported | refactor(agents): say why an unparseable sent body refuses without its parse error; net old endpoint `1e668d43` applied to lane |
| Old delta | `9d0318c0ebb7af0fa4c40ecd9d2460b0aa3b2fda` | Ported | fix(agents): name the Gemini carrier before any hook can edit the built request; net old endpoint `1e668d43` applied to lane |
| Old delta | `43b0c2daf71be6436197ec5b339297b2ce233cc9` | Ported | fix(agents): hand a self-serializing transport a detached data copy of the checked request; net old endpoint `1e668d43` applied to lane |
| Old delta | `175d3d68c14cc6481afc952d8d1f33280368c6cd` | Ported | fix(codex): place an enforce agent's handoffs only on the managed Codex binary; net old endpoint `1e668d43` applied to lane |
| Old delta | `e6589823977795f93a81ca007569a23adf9cb41a` | Ported | docs(cli): sovereign placement needs the managed Codex binary; self-serializing routes send a checked copy; net old endpoint `1e668d43` applied to lane |
| Old delta | `24f5743a8a4cf8db6288c3281d9a5bb5a49f836c` | Ported | fix(agents): carry the platform abort signal the embedded stream places in a Google SDK request; net old endpoint `1e668d43` applied to lane |
| Old delta | `38ade8fc6ec20a011fc285f5dd49b3bf06f93616` | Ported | docs(cli): name every Gemini route whose native video falls back under enforce; net old endpoint `1e668d43` applied to lane |
| Old delta | `65bb34100023fc311796bd6577220ad1a29fdf88` | Ported | test(agents): let the embedded sibling getter edit only after the check passes; net old endpoint `1e668d43` applied to lane |
| Old delta | `189d3d137c6d613ed75fc304bc30aef9668ba4c5` | Ported | test(agents): pin Gemini native video under sovereign enforce on the real Google plugin; net old endpoint `1e668d43` applied to lane |
| Old delta | `f79ea7776fb9fa755f7a4a7eed0b62bb1e0b4f1b` | Ported | test(agents): pin sibling-getter refusals and cancellation on each Google route under enforce; net old endpoint `1e668d43` applied to lane |
| Old delta | `9b74fa97bfedcdc324ab34ee243fc2aa0739e9ea` | Ported | test(agents): cancel from the caller's signal too, the half the check passes on; net old endpoint `1e668d43` applied to lane |
| Old delta | `db9b607c59778060a0480b26d9d4a76e3b616815` | Ported | test(agents): close the ChatGPT WebSocket leak and make the video pins' log check real; net old endpoint `1e668d43` applied to lane |
| Old delta | `3434191350807beac040981c542b63cc9dfdee85` | Ported | fix(agents): check the exact JSON Google transports send after video materialization; net old endpoint `1e668d43` applied to lane |
| Old delta | `bfc217ec4925d62ab542e9a06fbfb41e13e78ca2` | Ported | test(agents): build the Google video rows without spreading inside map; net old endpoint `1e668d43` applied to lane |
| Old delta | `ed069b2cb5b2cf00665f6aa67b428ad6cf32d9a4` | Ported | docs(cli): Google transports hand the JSON they send back to the sovereign check; net old endpoint `1e668d43` applied to lane |
| Old delta | `d258ecb80f79ccc91c1aad31102d410ea7348eef` | Ported | fix(agents): refuse a provider request that contains itself; net old endpoint `1e668d43` applied to lane |
| Old delta | `b8c1c43bfce114b369f3cd44078498d5c17ced91` | Ported | test(agents): one owner test for the admitted JSON and the request inside itself; net old endpoint `1e668d43` applied to lane |
| Old delta | `b5117f5de25b5bf0c28eb05d8171da6ce42431ac` | Ported | Merge #1571 (sovereign prompt wiring, phase A, default off) onto the continuation composite f9fcd3a5; net old endpoint `1e668d43` applied to lane |
| Old delta | `712eb7b1b35553735347152c624b3d5498ce4b52` | Ported | Merge codeagent/cont-harness-prose (continuation guidance in the harness base prompt) into the #1001 composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `bc391b84701a8306c8dba637e7281ea8665c2b8e` | Ported | test(continuation): pin the harness-base continuation guidance beside sovereign slots on the Codex route; net old endpoint `1e668d43` applied to lane |
| Old delta | `7be02537e7e92c290e7619e9c3050ebc8fb06d7c` | Ported | fix(sovereign): list sovereign-redaction in the PR wrapper inventory; net old endpoint `1e668d43` applied to lane |
| Old delta | `280ed0c951da5087bb207674f299fdd59efb197e` | Ported | fix(sovereign): clear the new uncommented type assertions; net old endpoint `1e668d43` applied to lane |
| Old delta | `297a969a71528cce9691246fd4b77e6efab5d8c5` | Ported | test(sovereign): keep real exports in the sovereign prompt mocks; net old endpoint `1e668d43` applied to lane |
| Old delta | `51a3f5feec828de23ef871304cae39c98457885b` | Ported | fix(sovereign): clear the four new Knip unused exports; net old endpoint `1e668d43` applied to lane |
| Old delta | `a46d87c92fa890c006a188a98cec7170e57212ea` | Ported | test(sovereign): allocate the phase-A wiring tests' measured lines; net old endpoint `1e668d43` applied to lane |
| Old delta | `78bdedfd2988fabf2cb2f041ef810f02b9f26a6c` | Ported | Merge #1001 v3 (a46d87c9) into cont-v9-1001: sovereign prompt wiring on cont-v9's renderer; net old endpoint `1e668d43` applied to lane |
| Old delta | `ede3c89319fb158b61f44bb5a40812e678255b70` | Ported | fix(agents): refuse a sovereign prompt agent's session fork at admission (#1001 Q3); net old endpoint `1e668d43` applied to lane |
| Old delta | `ce92a8942e318e801354d487c04e3d10fd51f1d9` | Ported | fix(agents): refuse the before_model_request hook for a sovereign prompt agent (#1001 Q4); net old endpoint `1e668d43` applied to lane |
| Old delta | `a6275c19af647b34fd7f4a47ebece83fc05d888c` | Ported | test(agents): a sovereign body renders whole past its manifest section budget (#1001 Q5); net old endpoint `1e668d43` applied to lane |
| Old delta | `f64ff16c6aaa2962b2b09cab124fe3cd585779bd` | Ported | test(absorb): allocate the #1001 re-port's measured test-line growth; net old endpoint `1e668d43` applied to lane |
| Old delta | `f8570c8a18a8e0ab054e0783b26eb237deac36c6` | Ported | test(agents): pass the request gate's config in the root provider-policy test (#1001 Q4); net old endpoint `1e668d43` applied to lane |
| Old delta | `624ee1ed56d483a30aae94a8cd61740831cfe69b` | Ported | fix(codex): refuse a sovereign prompt agent's native session fork at its common entry (#1001 O1); net old endpoint `1e668d43` applied to lane |
| Old delta | `4d67a1445e6971a5ddf3fe3c42d9e8689b7b074e` | Ported | fix(logging): a cycle back-edge leaves sovereign redaction as a content-free marker (#1001 O6, 1/2); net old endpoint `1e668d43` applied to lane |
| Old delta | `10611d42282303553376f5caf39d642cad8b1b50` | Ported | fix(logging): an object past the sovereign redaction depth bound leaves as a marker (#1001 O6, 2/2); net old endpoint `1e668d43` applied to lane |
| Old delta | `e6082d0edbe39cb7f4dab523ead0faf28dbca6f7` | Ported | fix(agents): the harness base keeps each sovereign body's bytes through its blank-line collapse (#1001 O7); net old endpoint `1e668d43` applied to lane |
| Old delta | `dff5b945b165397b10ab6a3e1de71836eee98dab` | Ported | test(logging): mirror 🌻's R1 reproducer case for case for the O6 redaction fix (#1001 O6); net old endpoint `1e668d43` applied to lane |
| Old delta | `4c3d3f13da14fcbb31da330a30608296976b0cea` | Ported | test(logging): mirror 🌻's depth-extended R1 reproducer (depth-16 / depth-17) for O6 (#1001 O6); net old endpoint `1e668d43` applied to lane |
| Old delta | `c1d59da08aefdbfdf7f13db6662e9c34a9d514f7` | Ported | test(agents): mirror 🌻's R2 render-byte probe for the O7 harness-base fix (#1001 O7); net old endpoint `1e668d43` applied to lane |
| Old delta | `01dff638cd8483f8a47006ad6cabba23ac4b6e0e` | Ported | refactor(plugin-sdk): carry the sovereign prompt checks to Codex through a private SDK entrypoint (#1001 O5); net old endpoint `1e668d43` applied to lane |
| Old delta | `47be8e64b11f413895c82117248e036117ef7b2d` | Ported | refactor(agents): declare each API's system-prompt carrier as data the request check reads (#1001 O4); net old endpoint `1e668d43` applied to lane |
| Old delta | `c08f3688e7c5ac69c9053f5a41e1591b064c4882` | Ported | docs(agents): document the loader's two generation-id checks as the O3 ratchet exception (#1001 O3); net old endpoint `1e668d43` applied to lane |
| Old delta | `0a13b4fca6ee74c8dc173428571acddb5dce8e5b` | Ported | fix(cli): `sovereign slots` publishes the embedded route as unsupported while its series refuses (#1001 Q2 label); net old endpoint `1e668d43` applied to lane |
| Old delta | `9a1810bffb167b21f444067d1a74e5c9128c23bb` | Ported | refactor: extract sibling modules so the O2 production files return to their caps (#1001 O2, 1/2); net old endpoint `1e668d43` applied to lane |
| Old delta | `cb447155bcd38b669928b8e78a46bd6449bc0916` | Ported | test: extract test support so the O2 test files return to their caps (#1001 O2, 2/2); net old endpoint `1e668d43` applied to lane |
| Old delta | `ff888c407007159a356b8ca3231530b9979555d2` | Ported | test(cli): keep the moved TTS hydration cases inside the test-lines ratchet (#1001 O2); net old endpoint `1e668d43` applied to lane |
| Old delta | `be6b20f18210b5d257c581e24e9d6092df8ebc0b` | Ported | chore(test-lines): record the #1001 open-items successor's own test lines; net old endpoint `1e668d43` applied to lane |
| Old delta | `cbfa61cf098dbba56e1a4b78facf17ff4fcb7266` | Ported | fix: clear the static findings the successor's own commits added (#1001 O1, O7, Q2 label); net old endpoint `1e668d43` applied to lane |
| Old delta | `085adfa153b91c6ff1884ea7a030e304de87d6c3` | Ported | chore(test-lines): the successor's measured growth after cbfa61cf is +318 (O1 +73); net old endpoint `1e668d43` applied to lane |
| Old delta | `69e8be2b016468897d0e530de44509c5ddcabf17` | Ported | build(ratchets): except exactly the loader's two fingerprinted generation-id checks (#1001 O3); net old endpoint `1e668d43` applied to lane |
| Old delta | `64b0736a235dc201ba39ec6e4ea9d3ab7fad5686` | Ported | test(plugin-sdk): pin the sovereign prompt carrier entrypoint private (#1001 O5); net old endpoint `1e668d43` applied to lane |
| Old delta | `a2497a1e2634bc3fc8943c3a69bf97306c1d5adb` | Ported | chore(test-lines): add the O3 exception and O5 pin tests to the successor's record (+422); net old endpoint `1e668d43` applied to lane |
| Old delta | `2da5cd1aa1e55c064ea71a1bcfac136042aee02b` | Ported | docs(logging): say exactly what sovereign redaction returns (#1001 O6 nit); net old endpoint `1e668d43` applied to lane |
| Old delta | `c63fced1ce51b3396f75f719fde80fddce418aca` | Ported | docs(logging): keep the redaction cast's SAFETY comment directly above it (#1001 O6 nit); net old endpoint `1e668d43` applied to lane |
| Old delta | `fc98c8e11eb6aa085a08f1511cb9aa2133aee8f1` | Ported | test(ratchets): drive the O3 exception test only through the ratchet's own entry (#1001 O3); net old endpoint `1e668d43` applied to lane |
| Old delta | `8d7944760413892fed435e7ce81eeaed0e2636b0` | Ported | chore(test-lines): the successor's measured growth after fc98c8e1 is +421; net old endpoint `1e668d43` applied to lane |
| Old delta | `0b8f80cbb9e12fe2f8bcd5eb19946a09cb191472` | Ported | Merge #1001-open (8d794476) into cont-v9 56ecbf6e (local composition, not pushed); net old endpoint `1e668d43` applied to lane |
| Old delta | `a338564c703883595ff7eda97b535550da340e4b` | Ported | fix(agents): log why a prompt or replayed media load failed; net old endpoint `1e668d43` applied to lane |
| Old delta | `5f4d1cfe1c57ece8a35f8ef71fd3802d8360cd02` | Ported | fix(agents): re-read media staged in a session's own worktree; net old endpoint `1e668d43` applied to lane |
| Old delta | `85140cb50a28683bbd340afa890a33640f46b3b5` | Ported via successor | test: allocate 42 test lines for worktree media replay (#1594); allocation renamed/replaced by `373d6ab7` in old endpoint |
| Old delta | `110884bdb6ad931b44f376dd39b114ea5e63ad78` | Ported | chore: name the test-lines allocation for #209868; net old endpoint `1e668d43` applied to lane |
| Old delta | `08db0169e73a7ecc978ca8df2a25e20f363c3516` | Ported | chore: cite the upstream issue in the #209868 allocation; net old endpoint `1e668d43` applied to lane |
| Old delta | `863cf9133012f597001f3191ec54a69e2384dc8b` | Ported | test: cite upstream #209867 in the worktree-replay suites; net old endpoint `1e668d43` applied to lane |
| Old delta | `a92f4ee4b4124c7e66c8a31d56f3d5dde311614f` | Ported | Merge 1594-on-cont-v9 (863cf913) into the cont-v9 + #1001-open composition (local, not pushed); net old endpoint `1e668d43` applied to lane |
| Old delta | `5bc172fc60d75329092bc278077bc329b2ebab6c` | Ported | fix(agents): keep canonical-workspace media for harness sessions in a worktree; net old endpoint `1e668d43` applied to lane |
| Old delta | `16e9dfbc8b880a56cd52c7312f5ae313cbabcaba` | Ported | test(agents): keep restricted harness attempts in a worktree on session media roots; net old endpoint `1e668d43` applied to lane |
| Old delta | `4f91e25aa2e6ee0450740453e384f56fb4a86403` | Ported | fix(agents): widen harness context media roots only for Full-access attempts; net old endpoint `1e668d43` applied to lane |
| Old delta | `cf6cde82f2c4e2899f30bb54719d16578fb2d6aa` | Ported | test(agents): pin harness context media widening for unset modes and ceilings; net old endpoint `1e668d43` applied to lane |
| Old delta | `ba22232f1df9dbc5367fd553b14350c8ca3e9400` | Ported | Merge ctx-media-on-cont-v9 (cf6cde82) into the cont-v9 + #1001-open + #1594 composition (local, not pushed); net old endpoint `1e668d43` applied to lane |
| Old delta | `5db7fb01d5e7f99279cf599cec09959315264a8a` | Already in absorbed line | test(vitest): drop the phantom session-fork-context sovereign test path; obsolete test path/comment absent at pure `1320e340` |
| Old delta | `6dd6053c4b2b5958753ef1216de62bd03dc0f10f` | Ported | Merge codeagent/cont-v9-1001-open 5db7fb01 into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `e556e1b555f279bd5b2a6ce012bdc1accef20722` | Already in absorbed line | test(vitest): drop the orphaned sovereign fork rebuild comment; obsolete test path/comment absent at pure `1320e340` |
| Old delta | `92e27f80d5583b2489d138db83e43d38b4713cd7` | Ported | Merge codeagent/cont-v9-1001-open e556e1b5 into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `bc3860b34004050230bd798328638f946a77aa2a` | Ported | fix(agents): read a media load error's code without a type assertion; net old endpoint `1e668d43` applied to lane |
| Old delta | `d19ee9c9472a44d2a5757076819aa6c5fe6aac48` | Ported | Merge codeagent/1594-on-cont-v9-assert-fix (bc3860b3) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `373d6ab7fdc8a245c26a9de09896419a3540cfd5` | Ported | test: allocate the #209868 backport's other 400 test lines in the fork (#1594); net old endpoint `1e668d43` applied to lane |
| Old delta | `bea868c9e40361db7221149e25c709213e17e516` | Ported | Merge codeagent/1594-on-cont-v9-allocation (373d6ab7) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `9194b6760ec9380dc7ca6819b05157e044ec8433` | Ported | test: allocate 224 test lines for harness context media in a worktree (#1594); net old endpoint `1e668d43` applied to lane |
| Old delta | `f159e573a1ec03c53f5c2ec0bdd36dd04cbe37fe` | Ported | Merge codeagent/ctx-media-on-cont-v9-allocation (9194b676) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `ec28550ab044f8838ca537fad6df48d0d79ead42` | Ported | feat(build): declare the sovereign-prompts-enforce build capability (#1001); net old endpoint `1e668d43` applied to lane |
| Old delta | `00f9d7bc042d5abb124c820148a299b775a4e7c0` | Ported | Merge codeagent/cont-v9-1001-open-enforce-capability (ec28550a) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `1a9f489aed8a66e7539c6d040bc837aebdd0260c` | Already in absorbed line | The pure `manager-search-orchestration.ts` runs a CLI search sync before an empty-index search bootstrap; the old no-sync failure mode is absent. Removing this commit's nine-line fallback still passes the real endpoint suite (3/3). |
| Old delta | `8c6944834799f9c69c4a91e45b2719f9599dfabd` | Already in absorbed line | Original patch of the same memory-core fix; pure-line CLI search sync covers its failure mode. |
| Old delta | `752a8213f5ecd02608d0acc429fa854aff05a293` | Dropped | Old test-line allocation for the retired worker-OOM/reindex-failure writer; that writer is absent on the absorbed line, and the old test duplicated current real endpoint proof. |
| Old delta | `abd870c50122a64683c2ed2924db77a3bb0bd600` | Ported | Merge commit '752a8213f5ecd02608d0acc429fa854aff05a293' into ronan/cont-composite-refusal-20261202; net old endpoint `1e668d43` applied to lane |
| Old delta | `489814b6dcbcd7905c10c24dda97e8e765ca8dbd` | Already in absorbed line | The restart-drain binder was removed in the pure mailbox owner, as in this fix; its grafted ingress cancellation test was dropped because pure commit `0d9ead22086d435e9bb2ded2fd2f5f4007dd6829` explicitly cut that API and assigned it to #1419. |
| Old delta | `1e81f87f2d609ef469c0b2027561989182521974` | Already in absorbed line | Merge #1597 carries `489814b6`; pure mailbox restart cleanup already owns the fix, while its ingress cancellation graft was cut by `0d9ead2208`. |
| Old delta | `7280bb3dc15778e7efbc4193369031998744b0fb` | Ported | test(reply): adopt before turn work in the withdrawn-steer custody fixture; net old endpoint `1e668d43` applied to lane |
| Old delta | `91569d0ae83dae328fcb9845b8a3670bfd3393aa` | Ported | Merge #1595 (7280bb3d, codeagent/cont-v9-steer-withdrawn-fixture) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `16d33a13897316d4cb92949901f57079fbb988f3` | Ported | fix(build): allocate +2,504 plugin SDK declaration bytes for the #1001-open sovereign-prompt contracts; net old endpoint `1e668d43` applied to lane |
| Old delta | `bb847cd6e3493846440f4a73165bba8a29ffe39d` | Ported | test(tui): keep PTY children offline so exit never waits on an fd install; net old endpoint `1e668d43` applied to lane |
| Old delta | `8d42dcf87901d45e45edb3370fc556e4a1e993a0` | Ported | test(tui): share the PTY offline-case setup so the test-lines ratchet passes; net old endpoint `1e668d43` applied to lane |
| Old delta | `c88818a5de00e254f4d651def58a646b18942487` | Ported | Merge openclaw#1598 (PTY harness offline fixture) into candidate; net old endpoint `1e668d43` applied to lane |
| Old delta | `fbaecfc16817448d59b424adf9414fd7a063f006` | Ported | fix(state): a released agent DB whose file is gone revokes only its own receipt; net old endpoint `1e668d43` applied to lane |
| Old delta | `b134de252e843b16422f82a6a5e59df6d7b94a1a` | Ported | test-lines: allocation record for #1599's lease regression (33 lines); net old endpoint `1e668d43` applied to lane |
| Old delta | `dead717039d4bed195f6686f53a2929a318a9dbd` | Ported | Merge openclaw#1599 (agent DB lease fix + test-lines allocation) into candidate; net old endpoint `1e668d43` applied to lane |
| Old delta | `5db67fcec07d82186a0b874240991fe781f66a7e` | Ported | test(subagents): wait for the delete dispatch, not a 1 s budget, in the yield fence case; net old endpoint `1e668d43` applied to lane |
| Old delta | `0aee815135849b389e2c99b63344231605585d5e` | Ported | test(subagents): drop a blank line from the yield fence case; net old endpoint `1e668d43` applied to lane |
| Old delta | `445d0adc676e09eba11dc98417bad5be172d0739` | Ported | build(test-lines): allocate 14 lines for the delete-fence yield case (#1600); net old endpoint `1e668d43` applied to lane |
| Old delta | `906c238733495e06ad961fdc3e5435146ca1f23c` | Ported | Merge #1600 (445d0adc, codeagent/lifecycle-wait-margin2) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `09dbec0089deb8843f7b8fdb7b11a825cc747624` | Ported | test(continuation): wait for the CONTINUE_WORK:N hop-2 re-drive, not a fixed 150 ms; net old endpoint `1e668d43` applied to lane |
| Old delta | `0e7926ddb8d3098c35fbd102e757b23fa8becf65` | Ported | chore(test-lines): allocate 5 lines for the CONTINUE_WORK:N hop-2 event wait; net old endpoint `1e668d43` applied to lane |
| Old delta | `1c0054ee79072b1ae17ee41f5a4caa82bdb8771f` | Ported | test(continuation): pin the one durable wake so the hop-2 wait keeps "exactly once"; net old endpoint `1e668d43` applied to lane |
| Old delta | `9766b81d1f570915ad91e2b69767deba9ea90e34` | Ported | test(continuation): wait for the CONTINUE_WORK:N hop-2 call through withinTest, not a wall-clock deadline; net old endpoint `1e668d43` applied to lane |
| Old delta | `71261a3fff5f8891601295afecc8986619f265dd` | Ported | Merge #1601 (9766b81d, codeagent/cwt-event-wait) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `a8cea67c068833dcb4e1be0dbd053b4241d0ee4b` | Ported | fix(subagents): stop retrying session cleanup into a closed Gateway scope; net old endpoint `1e668d43` applied to lane |
| Old delta | `2970683549a5b521ddaef94eeaa21b9c5d71e90b` | Ported | test: allocate 57 test lines for the closed-scope subagent cleanup no-rearm; net old endpoint `1e668d43` applied to lane |
| Old delta | `06c9316436b05f36c53362d61207a51a6b98c854` | Ported | test(subagents): trim the bound cleanup cases to their distinct failures; net old endpoint `1e668d43` applied to lane |
| Old delta | `28c8cf9ea8639a625a65af2034c0b2f165061c3f` | Ported | fix(subagents): keep the cleanup retry unless the captured Gateway refused the delete; net old endpoint `1e668d43` applied to lane |
| Old delta | `11ea9439af40694b49d35782223b7c38f40d725a` | Ported | test(subagents): table the bound cleanup retry controls and record 56 test lines; net old endpoint `1e668d43` applied to lane |
| Old delta | `0fa82a37817f3ad99d9c20646e8619efab71e4f7` | Ported | Merge #1602 (11ea9439, codeagent/cleanup-closed-scope-no-rearm) into the candidate composite; net old endpoint `1e668d43` applied to lane |
| Old delta | `4d8773b4c352a245b4a31a0190c7947d95361bdf` | Ported | improve(continuation): say plainly that an agent controls its next turn (#1593 r2); net old endpoint `1e668d43` applied to lane |
| Old delta | `1e390e3233622c010836c673a6bba1c3fd843e9c` | Ported | test(continuation): pin staggered elections and the fold note's detail (#1593 gate 5); net old endpoint `1e668d43` applied to lane |
| Old delta | `03eddcefc7f633036a613e3f05e904d6431ad750` | Ported | test: allocate 173 test lines for the #1593 continuation prose and gate-5 pins; net old endpoint `1e668d43` applied to lane |
| Old delta | `d2fa209ed84108826e65b37c4c7d311948c7b0a0` | Ported | fix(continuation): name continue_delegate only where it is callable (#1604); net old endpoint `1e668d43` applied to lane |
| Old delta | `1e668d431b833fd67d99bd6aa85922b758e330bb` | Ported | trial: merge codeagent/fix-1604-p2 (d2fa209e) onto cand5 0fa82a37; net old endpoint `1e668d43` applied to lane |
| Assembly-only | `6f1062141d83fde44c64a97313563bc9dd0441ae` | Already in absorbed line | fix(absorb): fit cont-v9 under upstream's line caps and re-pin the fork's state layouts; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `887c9130e58f346e3758798db26afb261f22facf` | Already in absorbed line | fix(absorb): break the madge cycle the fork's delivery codec closed through delivery-queue-sqlite; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `aa0e9a3f2525b90fb2793531c9534ea7231e3e81` | Already in absorbed line | test(absorb): prune the mock-exports baseline entries the fork's tests already shed; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `bdc9542828f5f4085c33449b01fa62c07f881bc5` | Already in absorbed line | fix(absorb): allocate continuation's plugin SDK declarations and regenerate the worker inventory; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `980197b7910fcc1599229da06eeed7698275564e` | Already in absorbed line | fix(absorb): fleet-42 catalog input, telegram drop receipt, and fork tests on upstream's moved contracts; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `1acf54e1d408935b68db96ee504d30fc6adb3044` | Already in absorbed line | fix(absorb): admit retained-operator wakes at start and move fork tests onto upstream's contracts; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `ac2237d04cfba0e0505bd3beace79c8d5e8ba8b4` | Already in absorbed line | fix(absorb): keep v43+ agent stores additive through the fork's step 46; pure `c877f33acb` moved recipient authority to v48 after upstream v47 |
| Assembly-only | `1c147610f0ed13e3ce6ad86b9a396b6020ddbbac` | Already in absorbed line | fix(absorb): allocate the plugin SDK declaration bytes of the wake admission type; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `26ccb75bf00e8c51151e87f4151796117588f313` | Already in absorbed line | fix(absorb): restart sentinel keeps upstream's no-implicit-agent-work boundary (🌊 ruling); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `dca0575ff9d4a3e90c91478a0afefc1fd2e43919` | Already in absorbed line | fix(absorb): subagent result projection keeps the source API for Responses item selection; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `f2bb7e60828e47422376029abd04076c60d720b5` | Already in absorbed line | fix(absorb): exact compaction replay charges the sanitized continue_delegate payload; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `66f30fb8a360ecd31d1ebe36ac055a6ee818fbf4` | Already in absorbed line | fix(absorb): compiled test workers mirror the host's build identity, capabilities included; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `c0a3011010fb6984e50fa822e8aa20dd70fd8141` | Already in absorbed line | fix(absorb): prune the stale message-handler.preflight max-lines baseline entry; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `00b74bc20cfd4e8c9314d75ccb09a7f73cdee9e5` | Already in absorbed line | fix(absorb): clear Knip's five fork-side unused exports without ignores; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `fe06f61e68f152ec16b26c3a3280db487f70348c` | Already in absorbed line | fix(absorb): Claude-CLI fallback prelude back in upstream's place (provider-branching ratchet); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `151019dbc95e8ee937afd07ba60759cd1ec2d14e` | Already in absorbed line | fix(absorb): session-identity fork floor at cont-v8, opt-in and shrink-only; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `c8c6124496df1231e6dd88d23c054e8daa9c88be` | Already in absorbed line | test(absorb): upstream's synthetic v41/v42 stores drop the fork's step-46 table; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `0e03eb2ba53e76df9e14d8c2fb8111aeadbec3d7` | Already in absorbed line | test(continuation): timeout-cap case follows UP's model rule and 85% trigger; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `8d8c0ee38bf37e2748527ad9131f406f0aa2a49f` | Already in absorbed line | fix(continuation): advance recipient authority after the prepared reference read; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `29722be70effd8ed2bea0de07130c14856476625` | Already in absorbed line | fix(continuation): custody boot read is a snapshot, not a write transaction; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `0831309ed1fe2fa4578dd3745fac367472044589` | Already in absorbed line | test(absorb): record the Mode-B candidate fixes' test-line growth; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `ceeb6a5792807fa3cca65ac9749a8fd8b820e5d8` | Already in absorbed line | fix(continuation): keep continue_work elections across run-entry's result copy (#1591); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `5777ff387b19296f898c37606db5b133bfbf56a6` | Already in absorbed line | feat(continuation): default maxDelayMs to 24 h, busy-skip ceiling stays 300 s; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `c6692ff3371c3c95ce0da0bc26f97bc73fc85480` | Already in absorbed line | test(gateway): settle the previous lifetime's session maintenance before the restart close (C4); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `14e06cfb21663430340036502de2a684393b72a1` | Already in absorbed line | fix(continuation): report continue_work election truthfully; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `461af50114f8bf649109fd826170eec2b77a554b` | Already in absorbed line | test: close truthful continuation status review; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `470f3d753ddda7db5a0b10b8b7a0f1c5a7f8d4ba` | Already in absorbed line | Merge #1588 (#1586 truthful continue_work election status) into cont-v9; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `caa25eab719b94defe2ff9b619d7b90aeb087256` | Already in absorbed line | test(continuation): continue_delegate receipt says elected, and a dispatch refusal reaches the next turn (#1589); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `674248235778ef336ada48e363030a5db9d6293d` | Already in absorbed line | fix(continuation): continue_delegate's immediate receipt says elected, not scheduled (#1589); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `02c445f17a905891ba5bfd2ffd25714613aea4c7` | Already in absorbed line | test(continuation): allocate the measured #1589 test-line growth; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `185338352b80f14c36606212e0489ac3afe38043` | Already in absorbed line | fix(continuation): dispatch needs the turn to end and the delay to elapse (#1590 review); pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `e44f7583ec6c10fda0aea1ba5d01b5bf8f272c9e` | Already in absorbed line | Merge #1590 (#1589 continue_delegate receipt says elected) into cont-v9; pure head `1320e340` owns the absorbed continuation contract |
| Assembly-only | `f5e65aaf0924764e65b7e785f27d0311f170904c` | Dropped | docs(absorb): record the #1588 and #1590 composition conflicts, and C4's kick.ts export as a fork delta; old absorption resolution log was obsolete on pure line |
| Assembly-only | `56ecbf6e438b4d537e0bd3e8ce3000b736e0c127` | Already in absorbed line | fix(test): await only the maintenance owners' started passes (C4 settle); pure head `1320e340` owns the absorbed continuation contract |

## Migration disposition

No new fork agent-schema migration exists in `56ecbf6e..1e668d43`. Assembly commit `ac2237d04cfba0e0505bd3beace79c8d5e8ba8b4` used version 46 on the old base; the absorbed pure line moved recipient authority to version 48 in `c877f33acb`, after upstream versions 43–47. Current upstream `main` at `95ca0f0cba2d5f59b447e9ab66496bfe9e699bfd` still declares agent schema version 47 (verified through its `openclaw-schema-versions.ts` via GitHub API). No version 42–48 was reused by this delta port.

## Validation

- Product SHA: `3e9eaa8b66a03fe7aa84c2eefcea3e35065c6367`. Local, tracking, and server lane refs equal. Fork base `1320e3400d745e0d89a9871b377d117ddd3e8295`; the local/tracking/server base refs equal.
- Port: `git merge-tree --write-tree --merge-base=56ecbf6e438b4d537e0bd3e8ce3000b736e0c127 1320e3400d745e0d89a9871b377d117ddd3e8295 1e668d431b833fd67d99bd6aa85922b758e330bb`; 45 conflict paths reconciled against the absorbed owners. The candidate changes 193 files. `git diff --check` passed and `git diff --name-only 1320e340..HEAD -- src/skills` is empty.
- Lock-matched dependencies installed only in the same-host separate checkout `source/openclaw-cand7-deps` at the candidate manifest and lock SHA. The linked worktree uses its same-host `node_modules` symlink. Physical tsgo version `7.1.0-dev.20261028.1` used for direct core, UI, extensions, scripts, and test-root-other checks, all passed.
- Focused Vitest: all 62 changed test files have a passing focused run with the repository runner, one worker, under their owning shard. The covered groups include continuation prompts (34), provider/request (129, one platform skip), finalization and sibling paths (123), Codex pinned base (4), Codex receipt and lifecycle (56), provider policy (12), compaction and harness selection (173), embedded sovereign and compaction (49), prompt inventory snapshots (5), sovereign off/BTW (18), prefix stability (28), media images (72), continuation custody and recovery (306 across 11 files), Gateway sovereign (6), real-config CLI (141), memory real endpoint (3), auto-reply steer adoption (16), TUI PTY (53 with one platform skip), Codex environment/handoff (73), state lease (17), entry capability (6), and root tooling/integrations (80).
- Repair negative controls: predecessor `77bb...` fails the pinned Codex harness-base regression before successor `134696`; predecessor `9da...` fails five real-config CLI rows before `c598`; predecessor `72ae...` fails the continue_delegate description row before `f63d`; predecessor `f63d...` fails the continue_work description row before `3614`; predecessor `3606...` fails the Codex fixture typecheck before `3e9`. Each successor passed its focused row or typecheck. Owner suites also cover alternate provider routes, restart, retry, lease, custody, and partial-failure paths.
- The old memory no-sync fix is already satisfied by the absorbed search owner, verified through the real memory endpoint (3/3). The old ingress cancellation API was intentionally removed in absorbed upstream `0d9ead22086d435e9bb2ded2fd2f5f4007dd6829` for #1419; the obsolete old test was dropped. Provider-policy APIs `runSummarizationCompletion` and `requestPreparedOpenAIResponsesCompaction` were removed by absorbed upstream `c8f846db87` and `d32c09f843`; the current compaction request boundary is covered by `compaction-session-agent.test.ts`.
- Static: `pnpm check --base 1320e3400d745e0d89a9871b377d117ddd3e8295` **passed** on exact candidate `3e9eaa8b66a03fe7aa84c2eefcea3e35065c6367` in the separate checkout. The first exact-head attempt failed only at the shallow-clone merge-base preflight; bounded history deepening resolved that infrastructure gap. Exact-head `pnpm tsgo:core:test` and `pnpm tsgo:extensions:test` passed. Static log: `/tmp/cand7-static-3e9-final-retry.txt`; typecheck logs: `/tmp/cand7-tsgo-core-test-3e9.txt`, `/tmp/cand7-tsgo-extensions-test-3e9.txt`.
- Acceptance path: **focused-only** with full local static and typecheck; Mode-B and Gate 3g were not dispatched under the workorder. No deploy, PR, presentation push, or seat write. The focused command form was `node scripts/run-vitest.mjs run --config test/vitest/vitest.<owner-shard>.config.ts --maxWorkers=1 <changed-test-paths>`; owner groups and pass counts are above, with `/tmp/cand7-*-tests*.txt` logs for each group. Exact static command was `pnpm check --base 1320e3400d745e0d89a9871b377d117ddd3e8295` from the lock-matched standalone checkout, followed by `pnpm tsgo:core:test` and `pnpm tsgo:extensions:test`.

## Outstanding external condition

The next pure head carrying the lazy sweep-accepted import and announce-envelope test has not appeared under `refs/heads/codeagent/j13-final*` as of the last server check; `j13-final3` remains at `1320e3400d745e0d89a9871b377d117ddd3e8295`. It must be merged into this branch when published, with affected proof rerun. The separate `deploy-bridge-42` is outside this lane.
