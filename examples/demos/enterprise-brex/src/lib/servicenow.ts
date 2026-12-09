export const SERVICE_NOW_BASE_URL =
  "https://hexawaretechnologiesincdemo8.service-now.com/api/now";
const encodedCredentials = Buffer.from(
  `${process.env.SERVICENOW_USERNAME}:${process.env.SERVICENOW_PASSWORD}`,
).toString("base64");
export const serviceNowApiHeaders = {
  Authorization: `Basic ${encodedCredentials}`,
  "Content-Type": "application/json",
};
