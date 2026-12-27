const WHOLESALE_FACTOR = 0.6;

export const PRICES = { honey: 10, candle: 5, soap: 4 };

export const wholesalePrice = (price) => price * WHOLESALE_FACTOR;
