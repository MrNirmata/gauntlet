# The journal

An append-only file of records, each of which carries the hash of the one before it. Runs, gateway decisions, approvals, risk decisions, and evidence all go into it. The code is in `src/journal`, the contract in `src/journal/types.ts`.

## Files

A journal is a directory with one writer.

| File                           | What it is                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------ |
| `segment-0000000000000001.log` | Records. The number is the seq of the first record in the file, so names sort in chain order.    |
| `checkpoints.log`              | Signed checkpoints, oldest first. Only there once one was signed.                                |
| `anchor`                       | What stands in for segments that were archived. Only there after an archive.                     |
| `index.cache`                  | Where each record is. A cache. Delete it when you like.                                          |
| `lock`                         | Who has the journal open for writing.                                                            |
| `ARCHIVE`                      | Marks a directory made by `gauntlet journal archive`. A journal in it does not open for writing. |

The directory is made with mode 0700 and the files with 0600.

## Frames

Every file but `lock` and `ARCHIVE` is made of frames, one to a line:

```
tag length crc synced hash payload\n
```

- `tag` is one character: `H` segment header, `+` a record with more of its batch after it, `.` the last record of a batch, `=` a mark, `#` a seal, `K` a checkpoint, `A` an anchor, `I` an index.
- `length` is the length of the payload in bytes, 8 hex digits.
- `crc` is the CRC-32C of the line without the CRC itself and without the line break, 8 hex digits.
- `synced` is how many bytes of this file were known to be on disk when the frame was written, 8 hex digits.
- `hash` is the SHA-256 of the payload, 64 hex digits.
- `payload` is canonical JSON (RFC 8785). It escapes line breaks, so a line break always ends a frame.

All digits are lower case. After its one frame, `index.cache` goes on with binary: for each record a 4-byte offset, then for each record a 4-byte stream number, both little-endian.

Ordinary tools read a segment. This prints the records, and recomputes the hash of the first one:

```
grep '^[.+] ' segment-0000000000000001.log | cut -d' ' -f6-
grep -m1 '^[.+] ' segment-0000000000000001.log | cut -d' ' -f6- | tr -d '\n' | shasum -a 256
```

## Chain

The payload of a record is the record without its `hash`. The hash of the record is the SHA-256 of that payload. The payload has the `prev` of the record in it, so each hash covers every record before it.

The `prev` of record 1 is the SHA-256 of `gauntlet-journal-genesis-v1`, a line break, and the journal id. The id is random, and it is in the header of every segment. Records of one journal do not chain up in another.

The batch marks `+` and `.` are not covered by the hash. Someone who can write the file can regroup records. That changes no record. At the very end of the file it can make the last records look like a torn batch, which is the same as cutting them off.

## Segments

A segment starts with a header that names the journal, and the seq and hash of the record before it. When the next group of appends does not fit in `segmentBytes` (64 MiB unless told otherwise), the segment gets a seal, is synced, and a new one is started. A group is never split over two segments, so a segment can be larger than the limit by one group.

A new segment is written under a temporary name, synced, and renamed. So a segment with a damaged header was damaged. It is not one that was being made.

`close` ends the last segment with a mark. Marks and seals hold the seq and hash of the head.

## Durability

All writing is done by one loop. While one group of appends is being synced, the next one gathers and shares the next sync.

| `sync`     | An append resolves         | A crash of the process loses | A power cut loses                                              |
| ---------- | -------------------------- | ---------------------------- | -------------------------------------------------------------- |
| `always`   | after its group was synced | nothing that resolved        | nothing that resolved                                          |
| `interval` | after the write            | nothing that resolved        | up to `syncIntervalMs` of records, plus the time of a sync     |
| `never`    | after the write            | nothing that resolved        | what the kernel had not written, up to all of the last segment |

A segment is synced before the next one is started, whatever the policy. A checkpoint syncs what it covers. Subscribers are told when the append resolves, so with `interval` and `never` they too can hear of a record that a power cut then takes.

`always` is as good as the sync of the system. On macOS Node asks for `F_FULLFSYNC`, which waits for the drive. A drive or a virtual disk that lies about its cache is not something the journal can see.

When a sync fails, the journal takes no more records until it is opened again. The kernel may drop the pages it could not write and report success the next time, so a second sync proves nothing. The appends of that group are rejected with an error that is not retryable. Their records may or may not be there when the journal is opened again: a `key` on each record makes it safe to append them again. Opening writes the bytes that were not known to be synced a second time and syncs them, because they may have been read from a cache that the disk never got.

When the disk is full, what was half written is cut off and synced, the group is rejected with a retryable error, and the journal goes on. If the cut fails, it is treated like a failed sync.

## Recovery

Opening reads what the index does not cover, checks it, and repairs the end of the last segment.

A write that a crash cut short is a torn write. Opening for writing cuts it off and says so in `recovery.torn`. Everything else that is wrong is damage: opening fails with the code `corrupt` and changes nothing.

The rule: bad bytes at offset X are a torn write if they are in the last segment and no intact frame after them has a `synced` greater than X. Otherwise they are damage. A frame is written only after `synced` was reached, so if one says that X was on disk, a crash did not leave X unwritten. Without the field, sectors that reach the disk out of order would look like damage, or damage would look like them.

A batch whose last record is missing is cut off from its first record.

What the rule cannot tell:

- After a crash there is no mark. Damage to the last group that was synced then looks like a write that was never finished, and it is cut off. `recovery.torn` reports it, but does not know that those records were once acknowledged. After a clean close the mark says so, and the same damage is `corrupt`.
- A file cut at the end of a batch looks like a shorter journal. Only a checkpoint shows it.

A record that fits its CRC and does not fit the chain is always damage. No torn write makes one.

The index is used only if its checksums hold, the segments it lists have the size it gives, and the last record it lists is in its place with its hash. Then opening reads only what came after. Damage in records that the index covers is found when they are read, since every read checks the CRC and the hash, or by `verify`, which reads every byte and uses no index.

## One writer

`lock` holds the pid, host name, and start time of the writer. If that process is gone, or its pid belongs to a process with another start time, the lock is taken over. Two processes that find the same dead owner cannot both do so. A lock from another host, or one that cannot be read, is never taken over: remove it by hand once you know that nobody has the journal open. The lock needs hard links, and it does not protect against someone who removes it.

`readOnly` takes no lock and writes nothing. It shows whole batches, and with a live writer the last of them may not be synced yet. `refresh` takes in what was added.

## Appends

- A record with a `key` that its stream has already returns the first record and writes nothing, if type and data are equal. If they are not, it is a `conflict`.
- A batch is judged record by record. Those with a known key are returned, the rest are written, all of them or none.
- `expectedVersion` needs a batch of one stream. If every record of the batch is there already under its key, the version is not checked: a retry carries the version from before its first try, and nothing is written.

## Checkpoints

A checkpoint is an Ed25519 signature over the line `gauntlet-journal-checkpoint-v1`, a line break, and the canonical JSON of `{hash, journal, seq, ts}`. One is written by `checkpoint()`, and after every `checkpointEvery` records.

A checkpoint that verifies proves that a holder of the private key signed this seq and hash for this journal. Since the hash covers all records before it, a journal whose record `seq` has that hash has the same records up to there as when it was signed.

So `verify` with the public key finds, up to the last checkpoint it has: a record that was changed, added, removed, or moved, a journal that was written anew, and a tail that was cut off to before the checkpoint.

It does not prove:

- Anything against someone who has the private key. They can write another history and sign it. If the key is on the machine that writes the journal, that is anyone who owns the machine.
- That nothing was cut off after the last checkpoint. Records after it can be removed without a trace.
- That nothing was cut off at all, if the attacker can also write `checkpoints.log`. They can remove the last checkpoints along with the records they cover. A copy of a checkpoint that is kept elsewhere closes this: `gauntlet journal verify <dir> --public-key <file> --checkpoint <file>`. It holds from that checkpoint back.
- That `ts` is right. It is what the clock of the signer said.
- That a record is true. The journal keeps what it was given.

With no public key, `verify` still holds the chain against the checkpoints, and says that it did not check who signed them.

## Bundles

`exportStream(stream)` makes one JSON document with every record of a stream, for someone who does not have the journal and should not see the rest of it. `verifyBundle(bundle, verifier)` checks it offline.

The records of one stream are scattered over the chain, and a chain can only be followed through every record in it. So the bundle has a Merkle tree instead, that of RFC 9162, section 2.1, over the hashes of all records in the journal in order. Each record comes with its path to the root. The signature is over the line `gauntlet-journal-bundle-v1`, a line break, and the canonical JSON of the statement: the journal id, the head, the root, the stream, the range of its versions, and the time. The exporter checks the whole chain before it signs.

A bundle that verifies proves that a holder of the key signed that these records, with this content and at these positions, were in the journal at that head, and that they were all of the versions `first` to `last` of the stream. A record that is changed, left out, added, or moved breaks it.

That there were no more records in the stream than `last` is the word of the signer. The verifier sees hashes of other records and cannot tell which streams they are in. The paths give away how many records the journal had, and the hashes of a few of them. A hash gives away a record to someone who can guess all of its content, its `prev` included.

## Archive

`archive({ to, through })` moves whole sealed segments to another directory. It rewrites nothing.

1. The segments are read and checked against the chain, up to the header of the one after them.
2. They are copied, synced, and read back.
3. `anchor` is written: the seq and hash where the chain goes on, the version of every stream, and the keys that were used. It is signed if there is a signing key.
4. The originals are removed.

A crash before step 3 leaves the journal as it was. After step 3 the segments are out of the journal, and the next `archive` removes what is left of them. Each archive needs a directory of its own. It has the anchor of the archive before it, so it is a journal that verifies by itself.

After an archive:

- `verify` starts from the anchor. With a public key, an anchor that is not signed is a problem.
- A checkpoint given with `--checkpoint` that covers archived records cannot be held against the chain here. It is a problem unless one of the public keys signed the anchor. The archive with that record can check it.
- A journal with a signing key does not open for writing, archive, or export on top of an anchor that none of its keys signed: the new signature would vouch for whatever the anchor says. After a change of keys, give the old public key. For a journal that was archived before it had a key, `trustAnchor`, or `--trust-anchor`, takes the anchor as it is.
- A read that would have to return archived records fails with `not-found`. A reader that folds a stream from its beginning must not get it without one. Pass `from: journal.firstSeq()` to read what is there.
- A key that was used in the archive is still known. The same record again is `not-found`, with the seq in `details`, and nothing is written. Another record is a `conflict`.

Anchors keep every stream name and every key for good, and so does the memory of an open journal. That is the price of versions and keys that never start over.

## Limits

| What                           | Limit                  |
| ------------------------------ | ---------------------- |
| Data of one record             | 16 MiB                 |
| One batch                      | 10,000 records, 64 MiB |
| Stream name, type, key         | 1024 UTF-16 units      |
| Appends that wait for the disk | 100,000, or 128 MiB    |
| Segment                        | 1 GiB                  |
| Bundle                         | 100,000 records        |

In memory an open journal has two numbers per record, and each stream's list of seqs, names, and keys. It has no bodies.

## Numbers

`node bench/journal.ts 1000000` on an Apple M5 with its internal disk, Node 25.9, records of about 300 bytes of data:

|                                       |                   |
| ------------------------------------- | ----------------- |
| `always`, 1 writer                    | 271 appends/s     |
| `always`, 64 writers                  | 16,894 appends/s  |
| `always`, 1024 writers                | 141,499 appends/s |
| `interval`, 64 writers                | 251,455 appends/s |
| `never`, 64 writers                   | 255,493 appends/s |
| Open 1,000,000 records with the index | 38 ms             |
| Open them without it                  | 3.1 s             |
| Verify them                           | 4.2 s             |

With one writer each append waits for its own sync, so the first line is the speed of the disk.
