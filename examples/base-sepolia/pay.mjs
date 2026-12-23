// Pay the sample seller and seal the record. Works against the mock seller and, with test USDC, the facilitator seller.
//
//   PRIVATE_KEY=0x... node examples/base-sepolia/pay.mjs
//   VERIFY_ON_CHAIN=1 asks Base Sepolia what the transaction did before sealing. Leave it unset for the mock seller.
import { SprBook } from "@luca-network/spr-sdk";
import { withLuca } from "@luca-network/spr-sdk/x402";
import { privateKeyToAccount } from "viem/accounts";

const key = process.env.PRIVATE_KEY;
if (!/^0x[0-9a-fA-F]{64}$/.test(key ?? "")) {
  console.error("Set PRIVATE_KEY to a throwaway Base Sepolia key, 0x and 64 hex digits. Never a key that holds real funds.");
  process.exit(1);
}

const book = new SprBook({
  dir: process.env.SPR_DIR ?? "./spr-books",
  agentId: process.env.SPR_AGENT_ID ?? "agt_sepolia",
  entity: process.env.SPR_ENTITY ?? "Example Co",
});
const verifyOnChain = process.env.VERIFY_ON_CHAIN === "1" ? (process.env.RPC_URL ? { rpcUrl: process.env.RPC_URL } : true) : false;
const pay = withLuca(book, { signer: privateKeyToAccount(key), verifyOnChain });
const res = await pay(process.env.SELLER_URL ?? "http://127.0.0.1:4021/weather", {
  luca: { purpose: "Base Sepolia weather sample", max_amount_minor: Number(process.env.MAX_AMOUNT_MINOR ?? 20000), currency: "USDC" },
});

if (res.luca.status !== "paid") {
  console.error(res.status, res.luca.failure?.reason ?? res.luca.status);
  process.exit(1);
}
console.log(res.luca.record.record_id, res.luca.record.binding, res.luca.record.within_consent);
