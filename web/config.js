// Public addresses and limits used by the dashboard. No secrets belong here.
window.MEALPASS_CONFIG = Object.freeze({
  network: 'testnet',
  rpcUrl: 'https://soroban-testnet.stellar.org',
  explorerTxBase: 'https://stellar.expert/explorer/testnet/tx/',
  explorerContractBase: 'https://stellar.expert/explorer/testnet/contract/',
  explorerAccountBase: 'https://stellar.expert/explorer/testnet/account/',
  recordUrl: './deployments/testnet.json',
  ledgerKeysUrl: './deployments/ledger-keys.json',
  repoUrl: 'https://github.com/jinseokim-a/mealpass',
  rpcTimeoutMs: 5000,
});
