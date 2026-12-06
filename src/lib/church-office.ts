/**
 * The church office's public contacts, shown on the homepage, in the footer and on registration,
 * and the parish's M-Pesa Pay Bill number and the name payments are made to (the Pay Bill's
 * business name, and the payee on cheques), on /give. One place to change them. Public
 * parish details, not personal data.
 */
export const CHURCH_OFFICE = {
  phone: "+254 790 255515",
  phoneHref: "tel:+254790255515",
  email: "ackemmanuelkengeleni@gmail.com",
  paybill: "5174731",
  payee: "ACK EMMANUEL CHURCH KENGELENI",
} as const;
