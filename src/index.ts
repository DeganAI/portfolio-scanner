import { createAgentApp } from "@lucid-dreams/agent-kit";
import { Hono } from "hono";
import { z } from "zod";
import { createPublicClient, http, formatUnits } from "viem";
import { mainnet, arbitrum, base } from "viem/chains";

// Input schema
const PortfolioInputSchema = z.object({
  wallet_address: z.string().describe("Wallet address to scan"),
  chain_ids: z.array(z.number()).describe("Chain IDs to scan (1, 42161, 8453)"),
  lp_entry_date: z.string().optional().describe("ISO date when LP positions were opened (for IL calculation)"),
});

// Output schema
const PortfolioOutputSchema = z.object({
  lp_positions: z.array(z.object({
    protocol: z.string(),
    pool_address: z.string(),
    token0_symbol: z.string(),
    token1_symbol: z.string(),
    token0_address: z.string(),
    token1_address: z.string(),
    token0_amount: z.number(),
    token1_amount: z.number(),
    token0_price_usd: z.number(),
    token1_price_usd: z.number(),
    total_value_usd: z.number(),
    chain_id: z.number(),
  })),
  yield_deposits: z.array(z.object({
    protocol: z.string(),
    vault_address: z.string(),
    asset_symbol: z.string(),
    asset_address: z.string(),
    deposited_amount: z.number(),
    current_value_usd: z.number(),
    apy: z.number().nullable(),
    chain_id: z.number(),
  })),
  total_portfolio_value_usd: z.number(),
  timestamp: z.string(),
});

const { app, addEntrypoint, config } = createAgentApp(
  {
    name: "Portfolio Scanner",
    version: "1.0.0",
    description: "Scans wallets for LP positions and yield deposits across multiple chains",
  },
  {
    config: {
      payments: {
        facilitatorUrl: "https://facilitator.daydreams.systems",
        payTo: "0x01D11F7e1a46AbFC6092d7be484895D2d505095c",
        network: "base",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        defaultPrice: "$0.10",
      },
    },
    useConfigPayments: true,
    ap2: {
      required: true,
      params: { roles: ["merchant"] },
    },
  }
);

// Chain configuration
const CHAIN_CONFIGS: Record<number, any> = {
  1: { chain: mainnet, rpc: "https://eth.llamarpc.com" },
  42161: { chain: arbitrum, rpc: "https://arb1.arbitrum.io/rpc" },
  8453: { chain: base, rpc: "https://mainnet.base.org" },
};

const clients: Record<number, ReturnType<typeof createPublicClient>> = {};

function getClient(chainId: number) {
  if (!clients[chainId]) {
    const config = CHAIN_CONFIGS[chainId];
    if (!config) {
      throw new Error(`Chain ${chainId} not supported`);
    }
    clients[chainId] = createPublicClient({
      chain: config.chain,
      transport: http(config.rpc),
    });
  }
  return clients[chainId];
}

// ERC20 ABI for balanceOf
const ERC20_ABI = [
  {
    name: "balanceOf",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "symbol",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
  {
    name: "decimals",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
] as const;

// Uniswap V3 Pool ABI (minimal)
const UNISWAP_V3_POOL_ABI = [
  {
    inputs: [],
    name: "slot0",
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

// CoinGecko token ID mapping for common tokens
const COINGECKO_IDS: Record<string, string> = {
  "WETH": "weth",
  "ETH": "ethereum",
  "USDC": "usd-coin",
  "USDT": "tether",
  "DAI": "dai",
  "WBTC": "wrapped-bitcoin",
  "UNI": "uniswap",
  "LINK": "chainlink",
  "AAVE": "aave",
};

// Fetch current token prices from CoinGecko (free, no API key)
async function fetchTokenPrices(symbols: string[]): Promise<Record<string, number>> {
  const prices: Record<string, number> = {};

  const ids = symbols.map(s => COINGECKO_IDS[s] || s.toLowerCase()).join(",");

  try {
    const response = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`
    );

    if (!response.ok) {
      console.error(`[PRICE] CoinGecko error: ${response.status}`);
      return prices;
    }

    const data = await response.json();

    symbols.forEach(symbol => {
      const id = COINGECKO_IDS[symbol] || symbol.toLowerCase();
      if (data[id]?.usd) {
        prices[symbol] = data[id].usd;
      }
    });
  } catch (error) {
    console.error(`[PRICE] Error fetching prices:`, error);
  }

  return prices;
}

// Simplified Uniswap V3 math - convert liquidity to token amounts
function getTokenAmountsFromLiquidity(
  liquidity: bigint,
  sqrtPriceX96: bigint,
  tickLower: number,
  tickUpper: number,
  currentTick: number,
  decimals0: number,
  decimals1: number
): { amount0: number; amount1: number } {
  // Simplified calculation - in production would use exact Uniswap V3 math
  // This is an approximation

  const sqrtPrice = Number(sqrtPriceX96) / (2 ** 96);
  const price = sqrtPrice * sqrtPrice;

  // Rough estimate of token amounts based on price and liquidity
  const liquidityNum = Number(liquidity);

  let amount0 = 0;
  let amount1 = 0;

  if (currentTick < tickLower) {
    // All in token0
    amount0 = liquidityNum / (10 ** decimals0);
  } else if (currentTick >= tickUpper) {
    // All in token1
    amount1 = liquidityNum * price / (10 ** decimals1);
  } else {
    // Mixed - rough split based on current price
    const totalValue = liquidityNum * Math.sqrt(price);
    amount0 = totalValue / 2 / (10 ** decimals0);
    amount1 = totalValue / 2 / price / (10 ** decimals1);
  }

  return { amount0, amount1 };
}

// Uniswap V3 NonfungiblePositionManager addresses
const UNISWAP_V3_POSITION_MANAGER: Record<number, string> = {
  1: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", // Ethereum
  42161: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", // Arbitrum
  8453: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", // Base
  10: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", // Optimism
  137: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", // Polygon
};

// Uniswap V3 Position Manager ABI (minimal)
const POSITION_MANAGER_ABI = [
  {
    inputs: [{ name: "owner", type: "address" }],
    name: "balanceOf",
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [
      { name: "owner", type: "address" },
      { name: "index", type: "uint256" },
    ],
    name: "tokenOfOwnerByIndex",
    outputs: [{ name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [{ name: "tokenId", type: "uint256" }],
    name: "positions",
    outputs: [
      { name: "nonce", type: "uint96" },
      { name: "operator", type: "address" },
      { name: "token0", type: "address" },
      { name: "token1", type: "address" },
      { name: "fee", type: "uint24" },
      { name: "tickLower", type: "int24" },
      { name: "tickUpper", type: "int24" },
      { name: "liquidity", type: "uint128" },
      { name: "feeGrowthInside0LastX128", type: "uint256" },
      { name: "feeGrowthInside1LastX128", type: "uint256" },
      { name: "tokensOwed0", type: "uint128" },
      { name: "tokensOwed1", type: "uint128" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

async function getTokenDecimals(client: any, tokenAddress: string): Promise<number> {
  try {
    const decimals = await client.readContract({
      address: tokenAddress as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "decimals",
    });
    return Number(decimals);
  } catch {
    return 18; // Default to 18
  }
}

// Uniswap V3 Factory to get pool address
const UNISWAP_V3_FACTORY: Record<number, string> = {
  1: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  42161: "0x1F98431c8aD98523631AE4a59f267346ea31F984",
  8453: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
};

async function getPoolAddress(client: any, token0: string, token1: string, fee: number, chainId: number): Promise<string | null> {
  const factoryAddress = UNISWAP_V3_FACTORY[chainId];
  if (!factoryAddress) return null;

  try {
    const poolAddress = await client.readContract({
      address: factoryAddress as `0x${string}`,
      abi: [{
        inputs: [
          { name: "tokenA", type: "address" },
          { name: "tokenB", type: "address" },
          { name: "fee", type: "uint24" },
        ],
        name: "getPool",
        outputs: [{ name: "", type: "address" }],
        stateMutability: "view",
        type: "function",
      }] as const,
      functionName: "getPool",
      args: [token0 as `0x${string}`, token1 as `0x${string}`, fee],
    });
    return poolAddress as string;
  } catch {
    return null;
  }
}

async function scanUniswapV3Positions(walletAddress: string, chainId: number) {
  const positions: any[] = [];

  const positionManagerAddress = UNISWAP_V3_POSITION_MANAGER[chainId];
  if (!positionManagerAddress) {
    console.log(`[SCANNER] Uniswap V3 not available on chain ${chainId}`);
    return positions;
  }

  try {
    const client = getClient(chainId);

    // Get number of positions owned
    const balance = await client.readContract({
      address: positionManagerAddress as `0x${string}`,
      abi: POSITION_MANAGER_ABI,
      functionName: "balanceOf",
      args: [walletAddress as `0x${string}`],
    });

    console.log(`[SCANNER] Found ${balance} Uniswap V3 positions on chain ${chainId}`);

    // Collect all token symbols for batch price fetch
    const tokenSymbols: string[] = [];

    // Fetch details for each position
    for (let i = 0; i < Number(balance) && i < 10; i++) { // Limit to 10 positions
      try {
        const tokenId = await client.readContract({
          address: positionManagerAddress as `0x${string}`,
          abi: POSITION_MANAGER_ABI,
          functionName: "tokenOfOwnerByIndex",
          args: [walletAddress as `0x${string}`, BigInt(i)],
        });

        const positionData = await client.readContract({
          address: positionManagerAddress as `0x${string}`,
          abi: POSITION_MANAGER_ABI,
          functionName: "positions",
          args: [tokenId],
        }) as any;

        if (positionData && positionData[7] > 0n) { // liquidity > 0
          const token0Address = positionData[2];
          const token1Address = positionData[3];
          const fee = Number(positionData[4]);
          const tickLower = Number(positionData[5]);
          const tickUpper = Number(positionData[6]);
          const liquidity = positionData[7];

          // Get token details
          const token0Symbol = await getTokenSymbol(client, token0Address);
          const token1Symbol = await getTokenSymbol(client, token1Address);
          const token0Decimals = await getTokenDecimals(client, token0Address);
          const token1Decimals = await getTokenDecimals(client, token1Address);

          tokenSymbols.push(token0Symbol, token1Symbol);

          // Get pool address and current tick
          const poolAddress = await getPoolAddress(client, token0Address, token1Address, fee, chainId);
          let currentTick = 0;
          let sqrtPriceX96 = 0n;

          if (poolAddress) {
            try {
              const slot0 = await client.readContract({
                address: poolAddress as `0x${string}`,
                abi: UNISWAP_V3_POOL_ABI,
                functionName: "slot0",
              }) as any;
              sqrtPriceX96 = slot0[0];
              currentTick = Number(slot0[1]);
            } catch (error) {
              console.error(`[SCANNER] Error fetching pool state:`, error);
            }
          }

          // Calculate token amounts
          const { amount0, amount1 } = getTokenAmountsFromLiquidity(
            liquidity,
            sqrtPriceX96,
            tickLower,
            tickUpper,
            currentTick,
            token0Decimals,
            token1Decimals
          );

          // Get uncollected fees
          const feesOwed0 = Number(positionData[10]) / (10 ** token0Decimals);
          const feesOwed1 = Number(positionData[11]) / (10 ** token1Decimals);

          positions.push({
            protocol: "Uniswap V3",
            pool_address: poolAddress || "unknown",
            token0_symbol: token0Symbol,
            token1_symbol: token1Symbol,
            token0_address: token0Address,
            token1_address: token1Address,
            token0_amount: amount0,
            token1_amount: amount1,
            fees_owed_0: feesOwed0,
            fees_owed_1: feesOwed1,
            token0_price_usd: 0, // Will be filled after price fetch
            token1_price_usd: 0, // Will be filled after price fetch
            total_value_usd: 0, // Will be calculated after prices
            chain_id: chainId,
            token_id: Number(tokenId),
            liquidity: Number(liquidity),
          });
        }
      } catch (error) {
        console.error(`[SCANNER] Error fetching position ${i}:`, error);
      }
    }

    // Fetch prices for all tokens
    if (tokenSymbols.length > 0) {
      const prices = await fetchTokenPrices([...new Set(tokenSymbols)]);

      // Update positions with prices and calculate total values
      for (const position of positions) {
        position.token0_price_usd = prices[position.token0_symbol] || 0;
        position.token1_price_usd = prices[position.token1_symbol] || 0;

        position.total_value_usd =
          position.token0_amount * position.token0_price_usd +
          position.token1_amount * position.token1_price_usd +
          position.fees_owed_0 * position.token0_price_usd +
          position.fees_owed_1 * position.token1_price_usd;
      }
    }
  } catch (error) {
    console.error(`[SCANNER] Error scanning Uniswap V3 on chain ${chainId}:`, error);
  }

  return positions;
}

async function getTokenSymbol(client: any, tokenAddress: string): Promise<string> {
  try {
    const symbol = await client.readContract({
      address: tokenAddress as `0x${string}`,
      abi: ERC20_ABI,
      functionName: "symbol",
    });
    return symbol as string;
  } catch {
    return "UNKNOWN";
  }
}

// Curve pool configurations
interface CurvePool {
  poolAddress: string;
  lpTokenAddress: string;
  name: string;
  coins: string[];
  chainId: number;
}

const CURVE_POOLS: CurvePool[] = [
  // Ethereum
  {
    poolAddress: "0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7",
    lpTokenAddress: "0x6c3F90f043a72FA612cbac8115EE7e52BDe6E490",
    name: "3pool",
    coins: [
      "0x6B175474E89094C44Da98b954EedeAC495271d0F", // DAI
      "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
      "0xdAC17F958D2ee523a2206206994597C13D831ec7", // USDT
    ],
    chainId: 1,
  },
  {
    poolAddress: "0xD51a44d3FaE010294C616388b506AcdA1bfAAE46",
    lpTokenAddress: "0xc4AD29ba4B3c580e6D59105FFf484999997675Ff",
    name: "tricrypto2",
    coins: [
      "0xdAC17F958D2ee523a2206206994597C13D831ec7", // USDT
      "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", // WBTC
      "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    ],
    chainId: 1,
  },
  {
    poolAddress: "0xDC24316b9AE028F1497c275EB9192a3Ea0f67022",
    lpTokenAddress: "0x06325440D014e39736583c165C2963BA99fAf14E",
    name: "stETH",
    coins: [
      "0x0000000000000000000000000000000000000000", // ETH (wrapped as WETH in queries)
      "0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", // stETH
    ],
    chainId: 1,
  },
  // Arbitrum
  {
    poolAddress: "0x7f90122BF0700F9E7e1F688fe926940E8839F353",
    lpTokenAddress: "0x7f90122BF0700F9E7e1F688fe926940E8839F353",
    name: "2pool",
    coins: [
      "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", // USDC
      "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", // USDT
    ],
    chainId: 42161,
  },
];

// Curve Pool ABI (minimal)
const CURVE_POOL_ABI = [
  {
    name: "balances",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "i", type: "uint256" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    name: "totalSupply",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

async function scanCurvePositions(walletAddress: string, chainId: number) {
  const positions: any[] = [];
  const client = getClient(chainId);

  // Get Curve pools for this chain
  const chainPools = CURVE_POOLS.filter(p => p.chainId === chainId);

  for (const pool of chainPools) {
    try {
      // Check LP token balance
      const lpBalance = await client.readContract({
        address: pool.lpTokenAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [walletAddress as `0x${string}`],
      });

      if (lpBalance === 0n) continue; // Skip if no balance

      // Get total supply of LP tokens
      const totalSupply = await client.readContract({
        address: pool.lpTokenAddress as `0x${string}`,
        abi: CURVE_POOL_ABI,
        functionName: "totalSupply",
      }) as bigint;

      // Calculate user's share percentage
      const sharePercentage = Number(lpBalance) / Number(totalSupply);

      // Get balances of each coin in the pool
      const coinBalances: { address: string; symbol: string; amount: number; decimals: number }[] = [];

      for (let i = 0; i < pool.coins.length; i++) {
        try {
          const coinAddress = pool.coins[i];

          // Get pool's balance of this coin
          const poolBalance = await client.readContract({
            address: pool.poolAddress as `0x${string}`,
            abi: CURVE_POOL_ABI,
            functionName: "balances",
            args: [BigInt(i)],
          }) as bigint;

          // Get coin details
          const symbol = await getTokenSymbol(client, coinAddress === "0x0000000000000000000000000000000000000000" ? "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" : coinAddress);
          const decimals = await getTokenDecimals(client, coinAddress === "0x0000000000000000000000000000000000000000" ? "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" : coinAddress);

          // Calculate user's share of this coin
          const userAmount = Number(poolBalance) / (10 ** decimals) * sharePercentage;

          coinBalances.push({
            address: coinAddress === "0x0000000000000000000000000000000000000000" ? "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" : coinAddress,
            symbol,
            amount: userAmount,
            decimals,
          });
        } catch (error) {
          console.error(`[SCANNER] Error fetching coin ${i} from Curve pool ${pool.name}:`, error);
        }
      }

      if (coinBalances.length >= 2) {
        // For now, just track the first two coins (most Curve pools are 2-3 coins)
        positions.push({
          protocol: `Curve ${pool.name}`,
          pool_address: pool.poolAddress,
          token0_symbol: coinBalances[0].symbol,
          token1_symbol: coinBalances[1].symbol,
          token0_address: coinBalances[0].address,
          token1_address: coinBalances[1].address,
          token0_amount: coinBalances[0].amount,
          token1_amount: coinBalances[1].amount,
          token0_price_usd: 0, // Will be filled after price fetch
          token1_price_usd: 0,
          total_value_usd: 0,
          chain_id: chainId,
          lp_balance: Number(lpBalance),
          share_percentage: sharePercentage * 100,
        });
      }
    } catch (error) {
      console.error(`[SCANNER] Error scanning Curve pool ${pool.name}:`, error);
    }
  }

  // Fetch prices for all tokens
  if (positions.length > 0) {
    const allSymbols = positions.flatMap(p => [p.token0_symbol, p.token1_symbol]);
    const prices = await fetchTokenPrices([...new Set(allSymbols)]);

    // Update positions with prices
    for (const position of positions) {
      position.token0_price_usd = prices[position.token0_symbol] || 0;
      position.token1_price_usd = prices[position.token1_symbol] || 0;
      position.total_value_usd =
        position.token0_amount * position.token0_price_usd +
        position.token1_amount * position.token1_price_usd;
    }
  }

  console.log(`[SCANNER] Found ${positions.length} Curve positions on chain ${chainId}`);
  return positions;
}

// Balancer pool configurations
interface BalancerPool {
  poolId: string;
  bptAddress: string;
  name: string;
  tokens: string[];
  chainId: number;
}

const BALANCER_VAULT_ADDRESS = "0xBA12222222228d8Ba445958a75a0704d566BF2C8"; // Same on all chains

const BALANCER_POOLS: BalancerPool[] = [
  // Ethereum
  {
    poolId: "0x5c6ee304399dbdb9c8ef030ab642b10820db8f56000200000000000000000014",
    bptAddress: "0x5c6Ee304399DBdB9C8Ef030aB642B10820DB8F56",
    name: "80BAL-20WETH",
    tokens: [
      "0xba100000625a3754423978a60c9317c58a424e3D", // BAL
      "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    ],
    chainId: 1,
  },
  {
    poolId: "0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8000200000000000000000019",
    bptAddress: "0x96646936b91d6B9D7D0c47C496AfBF3D6ec7B6f8",
    name: "50USDC-50WETH",
    tokens: [
      "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
      "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    ],
    chainId: 1,
  },
  // Arbitrum
  {
    poolId: "0x0510ccf9eb3ab03c1508d3b9769e8ee2cfd6fdcf00000000000000000000005d",
    bptAddress: "0x0510ccF9eB3ab03C1508D3B9769E8eE2Cfd6fDCf",
    name: "50WETH-50USDC",
    tokens: [
      "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", // WETH
      "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", // USDC
    ],
    chainId: 42161,
  },
];

// Balancer Vault ABI (minimal)
const BALANCER_VAULT_ABI = [
  {
    name: "getPoolTokens",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "poolId", type: "bytes32" }],
    outputs: [
      { name: "tokens", type: "address[]" },
      { name: "balances", type: "uint256[]" },
      { name: "lastChangeBlock", type: "uint256" },
    ],
  },
] as const;

async function scanBalancerPositions(walletAddress: string, chainId: number) {
  const positions: any[] = [];
  const client = getClient(chainId);

  // Get Balancer pools for this chain
  const chainPools = BALANCER_POOLS.filter(p => p.chainId === chainId);

  for (const pool of chainPools) {
    try {
      // Check BPT (Balancer Pool Token) balance
      const bptBalance = await client.readContract({
        address: pool.bptAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [walletAddress as `0x${string}`],
      });

      if (bptBalance === 0n) continue; // Skip if no balance

      // Get total supply of BPT
      const totalSupply = await client.readContract({
        address: pool.bptAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "totalSupply",
      }) as bigint;

      // Calculate user's share percentage
      const sharePercentage = Number(bptBalance) / Number(totalSupply);

      // Get pool token balances from Vault
      const poolData = await client.readContract({
        address: BALANCER_VAULT_ADDRESS as `0x${string}`,
        abi: BALANCER_VAULT_ABI,
        functionName: "getPoolTokens",
        args: [pool.poolId as `0x${string}`],
      }) as any;

      const tokens = poolData[0] as string[];
      const balances = poolData[1] as bigint[];

      // Filter out BPT token itself (Balancer includes it in the list)
      const tokenData: { address: string; symbol: string; amount: number; decimals: number }[] = [];

      for (let i = 0; i < tokens.length && tokenData.length < 2; i++) {
        const tokenAddress = tokens[i];

        // Skip BPT token itself
        if (tokenAddress.toLowerCase() === pool.bptAddress.toLowerCase()) continue;

        try {
          const symbol = await getTokenSymbol(client, tokenAddress);
          const decimals = await getTokenDecimals(client, tokenAddress);
          const balance = balances[i];

          // Calculate user's share of this token
          const userAmount = Number(balance) / (10 ** decimals) * sharePercentage;

          tokenData.push({
            address: tokenAddress,
            symbol,
            amount: userAmount,
            decimals,
          });
        } catch (error) {
          console.error(`[SCANNER] Error fetching token ${i} from Balancer pool ${pool.name}:`, error);
        }
      }

      if (tokenData.length >= 2) {
        positions.push({
          protocol: `Balancer ${pool.name}`,
          pool_address: pool.bptAddress,
          token0_symbol: tokenData[0].symbol,
          token1_symbol: tokenData[1].symbol,
          token0_address: tokenData[0].address,
          token1_address: tokenData[1].address,
          token0_amount: tokenData[0].amount,
          token1_amount: tokenData[1].amount,
          token0_price_usd: 0, // Will be filled after price fetch
          token1_price_usd: 0,
          total_value_usd: 0,
          chain_id: chainId,
          bpt_balance: Number(bptBalance),
          share_percentage: sharePercentage * 100,
        });
      }
    } catch (error) {
      console.error(`[SCANNER] Error scanning Balancer pool ${pool.name}:`, error);
    }
  }

  // Fetch prices for all tokens
  if (positions.length > 0) {
    const allSymbols = positions.flatMap(p => [p.token0_symbol, p.token1_symbol]);
    const prices = await fetchTokenPrices([...new Set(allSymbols)]);

    // Update positions with prices
    for (const position of positions) {
      position.token0_price_usd = prices[position.token0_symbol] || 0;
      position.token1_price_usd = prices[position.token1_symbol] || 0;
      position.total_value_usd =
        position.token0_amount * position.token0_price_usd +
        position.token1_amount * position.token1_price_usd;
    }
  }

  console.log(`[SCANNER] Found ${positions.length} Balancer positions on chain ${chainId}`);
  return positions;
}

// SushiSwap V2 pair configurations
interface SushiPair {
  pairAddress: string;
  name: string;
  token0: string;
  token1: string;
  chainId: number;
}

const SUSHISWAP_PAIRS: SushiPair[] = [
  // Ethereum
  {
    pairAddress: "0x397FF1542f962076d0BFE58eA045FfA2d347ACa0",
    name: "USDC-WETH",
    token0: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
    token1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    chainId: 1,
  },
  {
    pairAddress: "0x06da0fd433C1A5d7a4faa01111c044910A184553",
    name: "USDT-WETH",
    token0: "0xdAC17F958D2ee523a2206206994597C13D831ec7", // USDT
    token1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    chainId: 1,
  },
  {
    pairAddress: "0xCEfF51756c56CeFFCA006cD410B03FFC46dd3a58",
    name: "WBTC-WETH",
    token0: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", // WBTC
    token1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
    chainId: 1,
  },
  // Arbitrum
  {
    pairAddress: "0x905dfCD5649217c42684f23958568e533C711Aa3",
    name: "USDC-WETH",
    token0: "0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8", // USDC
    token1: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", // WETH
    chainId: 42161,
  },
  {
    pairAddress: "0xCB0E5bFa72bBb4d16AB5aA0c60601c438F04b4ad",
    name: "USDT-WETH",
    token0: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", // USDT
    token1: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", // WETH
    chainId: 42161,
  },
];

// Uniswap V2 Pair ABI (SushiSwap uses same interface)
const UNISWAP_V2_PAIR_ABI = [
  {
    name: "getReserves",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "reserve0", type: "uint112" },
      { name: "reserve1", type: "uint112" },
      { name: "blockTimestampLast", type: "uint32" },
    ],
  },
  {
    name: "token0",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    name: "token1",
    type: "function",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

async function scanSushiSwapPositions(walletAddress: string, chainId: number) {
  const positions: any[] = [];
  const client = getClient(chainId);

  // Get SushiSwap pairs for this chain
  const chainPairs = SUSHISWAP_PAIRS.filter(p => p.chainId === chainId);

  for (const pair of chainPairs) {
    try {
      // Check LP token balance (pair address is also the LP token)
      const lpBalance = await client.readContract({
        address: pair.pairAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [walletAddress as `0x${string}`],
      });

      if (lpBalance === 0n) continue; // Skip if no balance

      // Get total supply of LP tokens
      const totalSupply = await client.readContract({
        address: pair.pairAddress as `0x${string}`,
        abi: ERC20_ABI,
        functionName: "totalSupply",
      }) as bigint;

      // Calculate user's share percentage
      const sharePercentage = Number(lpBalance) / Number(totalSupply);

      // Get reserves
      const reserves = await client.readContract({
        address: pair.pairAddress as `0x${string}`,
        abi: UNISWAP_V2_PAIR_ABI,
        functionName: "getReserves",
      }) as any;

      const reserve0 = reserves[0];
      const reserve1 = reserves[1];

      // Get token details
      const token0Symbol = await getTokenSymbol(client, pair.token0);
      const token1Symbol = await getTokenSymbol(client, pair.token1);
      const token0Decimals = await getTokenDecimals(client, pair.token0);
      const token1Decimals = await getTokenDecimals(client, pair.token1);

      // Calculate user's share of each token
      const amount0 = Number(reserve0) / (10 ** token0Decimals) * sharePercentage;
      const amount1 = Number(reserve1) / (10 ** token1Decimals) * sharePercentage;

      positions.push({
        protocol: `SushiSwap ${pair.name}`,
        pool_address: pair.pairAddress,
        token0_symbol: token0Symbol,
        token1_symbol: token1Symbol,
        token0_address: pair.token0,
        token1_address: pair.token1,
        token0_amount: amount0,
        token1_amount: amount1,
        token0_price_usd: 0, // Will be filled after price fetch
        token1_price_usd: 0,
        total_value_usd: 0,
        chain_id: chainId,
        lp_balance: Number(lpBalance),
        share_percentage: sharePercentage * 100,
      });
    } catch (error) {
      console.error(`[SCANNER] Error scanning SushiSwap pair ${pair.name}:`, error);
    }
  }

  // Fetch prices for all tokens
  if (positions.length > 0) {
    const allSymbols = positions.flatMap(p => [p.token0_symbol, p.token1_symbol]);
    const prices = await fetchTokenPrices([...new Set(allSymbols)]);

    // Update positions with prices
    for (const position of positions) {
      position.token0_price_usd = prices[position.token0_symbol] || 0;
      position.token1_price_usd = prices[position.token1_symbol] || 0;
      position.total_value_usd =
        position.token0_amount * position.token0_price_usd +
        position.token1_amount * position.token1_price_usd;
    }
  }

  console.log(`[SCANNER] Found ${positions.length} SushiSwap positions on chain ${chainId}`);
  return positions;
}

async function scanPortfolio(walletAddress: string, chainIds: number[]) {
  const lpPositions: any[] = [];
  const yieldDeposits: any[] = []; // Empty for now - lending positions covered by Lending Sentinel

  for (const chainId of chainIds) {
    console.log(`[SCANNER] Scanning chain ${chainId}...`);

    // Scan Uniswap V3 positions
    const uniV3Positions = await scanUniswapV3Positions(walletAddress, chainId);
    lpPositions.push(...uniV3Positions);

    // Scan Curve positions
    const curvePositions = await scanCurvePositions(walletAddress, chainId);
    lpPositions.push(...curvePositions);

    // Scan Balancer positions
    const balancerPositions = await scanBalancerPositions(walletAddress, chainId);
    lpPositions.push(...balancerPositions);

    // Scan SushiSwap positions
    const sushiPositions = await scanSushiSwapPositions(walletAddress, chainId);
    lpPositions.push(...sushiPositions);
  }

  // Calculate total portfolio value
  const totalValue = lpPositions.reduce((sum, pos) => sum + pos.total_value_usd, 0);

  console.log(`[SCANNER] Total portfolio scan complete: ${lpPositions.length} positions found, $${totalValue.toFixed(2)} total value`);

  return {
    lp_positions: lpPositions,
    yield_deposits: yieldDeposits,
    total_portfolio_value_usd: totalValue,
  };
}

// Register entrypoint
addEntrypoint({
  key: "portfolio-scanner",
  description: "Scan wallet for LP positions and yield deposits across chains",
  input: PortfolioInputSchema,
  output: PortfolioOutputSchema,
  price: "$0.10",
  async handler({ input }) {
    const portfolioData = await scanPortfolio(input.wallet_address, input.chain_ids);

    return {
      output: {
        ...portfolioData,
        timestamp: new Date().toISOString(),
      },
    };
  },
});

// Create wrapper app for internal API
const wrapperApp = new Hono();

// Internal API endpoint (no payment required)
wrapperApp.post("/api/internal/portfolio-scanner", async (c) => {
  try {
    const apiKey = c.req.header("X-Internal-API-Key");
    const expectedKey = process.env.INTERNAL_API_KEY;

    if (!expectedKey) {
      console.error("[INTERNAL API] INTERNAL_API_KEY not set");
      return c.json({ error: "Server configuration error" }, 500);
    }

    if (apiKey !== expectedKey) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const input = await c.req.json();
    const validatedInput = PortfolioInputSchema.parse(input);

    const portfolioData = await scanPortfolio(validatedInput.wallet_address, validatedInput.chain_ids);

    return c.json({
      ...portfolioData,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[INTERNAL API] Error:", error);
    return c.json({ error: error instanceof Error ? error.message : "Internal error" }, 500);
  }
});

// Mount the x402 agent app
wrapperApp.route("/", app);

// Export for Bun
export default {
  port: parseInt(process.env.PORT || "3000"),
  fetch: wrapperApp.fetch,
};

console.log(`🚀 Portfolio Scanner running on port ${process.env.PORT || 3000}`);
console.log(`📝 Manifest: ${process.env.BASE_URL}/.well-known/agent.json`);
console.log(`💰 Payment address: ${config.payments?.payTo}`);
console.log(`🔓 Internal API: /api/internal/portfolio-scanner (requires API key)`);
