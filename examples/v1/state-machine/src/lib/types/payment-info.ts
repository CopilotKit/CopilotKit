export type CardInfo = {
  name: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  cardNumber: string;
  cardExpiration: string;
  cardCvv: string;
  type: string;
};

/**
 * December, three years from now. A fixed date would read as an expired card
 * once it passed, as "12/24" did.
 */
export function demoCardExpiration(now = new Date()): string {
  const year = (now.getFullYear() + 3) % 100;
  return `12/${String(year).padStart(2, "0")}`;
}

export const availableCardInfo: CardInfo[] = [
  {
    name: "John Doe",
    email: "john.doe@example.com",
    phone: "1234567890",
    address: "123 Main St, Anytown, USA",
    city: "Anytown",
    state: "CA",
    zip: "12345",
    cardNumber: "1234-5678-9012-3456",
    cardExpiration: demoCardExpiration(),
    cardCvv: "123",
    type: "Visa",
  },
  {
    name: "Jane Doe",
    email: "jane.doe@example.com",
    phone: "0987654321",
    address: "456 Main St, Anytown, USA",
    city: "Anytown",
    state: "CA",
    zip: "12345",
    cardNumber: "1234-5678-9012-3456",
    cardExpiration: demoCardExpiration(),
    cardCvv: "123",
    type: "Mastercard",
  },
  {
    name: "John Smith",
    email: "john.smith@example.com",
    phone: "1122334455",
    address: "789 Main St, Anytown, USA",
    city: "Anytown",
    state: "CA",
    zip: "12345",
    cardNumber: "1234-5678-9012-3456",
    cardExpiration: demoCardExpiration(),
    cardCvv: "123",
    type: "Visa",
  },
];
