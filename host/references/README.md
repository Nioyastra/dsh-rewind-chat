# Cross-chat @ references in the rc.5 host experiment

The native mention identifies a conversation. DSH snapshots its current surface when a new prompt references it. The adapter selects the active execution at capture time, records the public conversation ID as the source, and keeps earlier snapshots in recipient chats. The native snapshot budget, omission handling, and candidate ranking still apply.

Run the check from this repository. It first demonstrates the stale read on a host with the other revision adapters but the original reference resolver, then loads the reference adapter inside a temporary profile and repeats with the exact same mention.

```sh
python3 host/references/live-test.py
node --test host/references/generation-references.test.mjs
```

To assemble the source counterpart in a disposable checkout at DSH commit `9c2670d3bce5275e0d1610272958121af87787bb`, alongside the revision owner and session view changes, run the following from this repository. Set `dsh_checkout` to that checkout. Copying with `-L` materializes the shared generation reader next to the adapter, so all three source imports resolve within the native package. The installed desktop application is separate from this checkout.

```sh
git -C "$dsh_checkout" apply "$PWD/host/references/session-reference.patch"
cp -L host/references/generation-reads.mjs host/references/generation-references.mjs \
  host/references/generation-references.d.mts "$dsh_checkout/packages/context/session-reference/src/"
```
