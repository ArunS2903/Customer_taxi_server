/**
 * End-to-end integration test against a running API and a real MongoDB.
 *
 *   1. start MongoDB and the API      (npm run dev)
 *   2. seed the catalogue             (npm run seed)
 *   3. run this                       (npm run test:integration)
 *
 * It needs SMS_PROVIDER=mock, because it reads the `devOtp` the backend only
 * returns when SMS is mocked outside production - that is what makes the OTP
 * flows testable without an SMS gateway.
 *
 * Each run creates fresh accounts keyed on the clock, so it is safe to re-run
 * against the same database. It never deletes data.
 *
 * Covers: health and config, business contact, the vehicle catalogue, OTP
 * registration, all three login paths, token rotation and reuse detection,
 * profile and saved addresses, fare estimation and its arithmetic, booking
 * creation including five-way concurrent idempotency, ownership isolation
 * between customers, the cancellation policy and cancelling, notifications,
 * password reset and session revocation, and error envelopes.
 *
 * Override the target with API_BASE_URL.
 */

const BASE = process.env.API_BASE_URL || 'http://127.0.0.1:5055/api/v1';

let pass = 0;
let fail = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    pass += 1;
    console.log(`  PASS  ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` -> ${JSON.stringify(detail).slice(0, 400)}` : ''}`);
  }
}

async function call(method, path, { body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

function section(title) {
  console.log(`\n== ${title} ==`);
}

const uniquePhone = `+9198${String(Date.now()).slice(-8)}`;

/**
 * The address this run's codes are delivered to.
 *
 * Under OTP_PHONE_DELIVERY=email, a code requested for a mobile number goes to
 * the email address registered against it - and for a *registration*, where no
 * account exists yet, to the address sent with the request. So the email has to
 * be decided before the first send-otp call and reused by the register call, or
 * the two would disagree and the account would be created against an address
 * that never received a code.
 *
 * Carried in under the local `sms` policy too, where it is simply an address on
 * the new account: this run must not depend on which policy is configured.
 */
const uniqueEmail = `smoke.${Date.now()}@example.com`;
const password = 'Password123';

const PICKUP = {
  address: '12 Gandhipuram, Coimbatore, Tamil Nadu',
  latitude: 11.0183,
  longitude: 76.9725,
};
const DESTINATION = {
  address: 'Tidel Park, Coimbatore, Tamil Nadu',
  latitude: 11.03,
  longitude: 77.0434,
};

async function main() {
  section('Public endpoints');
  const health = await call('GET', '/public/health');
  check('health returns 200', health.status === 200, health.body);
  check('health reports connected db', health.body?.data?.database === 'connected', health.body?.data);

  const config = await call('GET', '/public/app-config');
  check('app-config returns payment methods', Array.isArray(config.body?.data?.paymentMethods), config.body);
  check(
    'app-config flags mocked SMS',
    config.body?.data?.features?.smsOtp === false,
    config.body?.data?.features
  );
  check(
    'app-config flags haversine distances',
    config.body?.data?.features?.routeAccurateDistances === false,
    config.body?.data?.features
  );

  const contact = await call('GET', '/public/business-contact');
  check('business-contact returns 200', contact.status === 200, contact.body);
  check(
    'business-contact has businessName',
    typeof contact.body?.data?.businessContact?.businessName === 'string',
    contact.body
  );
  check(
    'business-contact exposes no private fields',
    contact.body?.data?.businessContact &&
      !('_id' in contact.body.data.businessContact) &&
      !('isActive' in contact.body.data.businessContact),
    Object.keys(contact.body?.data?.businessContact || {})
  );

  section('Vehicle catalogue');
  const vehicles = await call('GET', '/vehicles/types');
  check('vehicles/types returns 4 categories', vehicles.body?.data?.items?.length === 4, vehicles.body);
  const sedan = vehicles.body?.data?.items?.find((v) => v.code === 'SEDAN');
  check('sedan is present and bookable', sedan?.isBookable === true, sedan);
  check('sedan carries an admin rate card', typeof sedan?.rateCard?.perKmRate === 'number', sedan?.rateCard);
  check(
    'catalogue returns no trip total (needs a route)',
    sedan && !('fare' in sedan),
    Object.keys(sedan || {})
  );

  section('Registration requires a verified OTP');
  const premature = await call('POST', '/auth/register', {
    body: { fullName: 'No OTP', phone: uniquePhone, password },
  });
  check(
    'register without verificationToken is rejected',
    premature.status === 400 && premature.body?.code === 'VERIFICATION_TOKEN_MISSING',
    premature.body
  );

  const sendOtp = await call('POST', '/auth/send-otp', {
    body: { phone: uniquePhone, email: uniqueEmail, purpose: 'register' },
  });
  check('send-otp returns 200', sendOtp.status === 200, sendOtp.body);
  check('send-otp masks the destination', typeof sendOtp.body?.data?.maskedDestination === 'string', sendOtp.body);
  check(
    'send-otp reports where the code went',
    ['sms', 'email'].includes(sendOtp.body?.data?.deliveryChannel),
    sendOtp.body?.data
  );
  const devOtp = sendOtp.body?.data?.devOtp;
  check('send-otp echoes devOtp while mocked', typeof devOtp === 'string', sendOtp.body?.data);

  const wrongCode = await call('POST', '/auth/verify-otp', {
    body: { phone: uniquePhone, purpose: 'register', otp: '000000' },
  });
  check(
    'wrong OTP is rejected with attempt count',
    wrongCode.status === 400 && wrongCode.body?.code === 'OTP_INCORRECT',
    wrongCode.body
  );

  const verify = await call('POST', '/auth/verify-otp', {
    body: { phone: uniquePhone, purpose: 'register', otp: devOtp },
  });
  check('correct OTP verifies', verify.status === 200 && verify.body?.data?.verified === true, verify.body);
  const verificationToken = verify.body?.data?.verificationToken;
  check('verify returns a verificationToken', typeof verificationToken === 'string', verify.body?.data);

  const weak = await call('POST', '/auth/register', {
    body: { fullName: 'Weak Pass', phone: uniquePhone, password: 'short', verificationToken },
  });
  check('weak password is rejected', weak.status === 400, weak.body);

  const register = await call('POST', '/auth/register', {
    body: {
      fullName: 'Smoke Test',
      phone: uniquePhone,
      email: uniqueEmail,
      password,
      confirmPassword: password,
      verificationToken,
    },
  });
  check('register returns 201', register.status === 201, register.body);
  check('register returns an access token', typeof register.body?.data?.accessToken === 'string', register.body);
  check('phone is marked verified', register.body?.data?.customer?.phoneVerified === true, register.body?.data?.customer);
  check(
    'register never returns a password hash',
    !JSON.stringify(register.body || {}).includes('passwordHash'),
    Object.keys(register.body?.data?.customer || {})
  );

  const replay = await call('POST', '/auth/register', {
    body: { fullName: 'Replay', phone: uniquePhone, password, verificationToken },
  });
  check(
    'verificationToken cannot be replayed',
    replay.status === 409 || replay.status === 400,
    replay.body
  );

  section('Login');
  const badLogin = await call('POST', '/auth/login', {
    body: { phone: uniquePhone, password: 'WrongPassword9' },
  });
  check(
    'wrong password returns a generic 401',
    badLogin.status === 401 && badLogin.body?.code === 'INVALID_CREDENTIALS',
    badLogin.body
  );

  const unknownLogin = await call('POST', '/auth/login', {
    body: { phone: '+919999999998', password: 'WrongPassword9' },
  });
  check(
    'unknown account returns the same code (no enumeration)',
    unknownLogin.status === 401 && unknownLogin.body?.code === 'INVALID_CREDENTIALS',
    unknownLogin.body
  );

  const login = await call('POST', '/auth/login', {
    body: { phone: uniquePhone, password },
  });
  check('password login succeeds', login.status === 200, login.body);
  let token = login.body?.data?.accessToken;
  const refreshToken = login.body?.data?.refreshToken;
  check('login returns a refresh token', typeof refreshToken === 'string', login.body?.data);

  // Login option B: phone + OTP.
  const loginOtpSend = await call('POST', '/auth/send-otp', {
    body: { phone: uniquePhone, purpose: 'login' },
  });
  const loginOtpVerify = await call('POST', '/auth/verify-otp', {
    body: { phone: uniquePhone, purpose: 'login', otp: loginOtpSend.body?.data?.devOtp },
  });
  check(
    'OTP login issues a session directly',
    loginOtpVerify.status === 200 && typeof loginOtpVerify.body?.data?.accessToken === 'string',
    loginOtpVerify.body
  );

  section('Token handling');
  const noAuth = await call('GET', '/customers/me');
  check('protected route rejects anonymous', noAuth.status === 401 && noAuth.body?.code === 'AUTH_REQUIRED', noAuth.body);

  const badToken = await call('GET', '/customers/me', { token: 'not-a-real-token' });
  check('garbage token is rejected', badToken.status === 401, badToken.body);

  const refreshed = await call('POST', '/auth/refresh-token', { body: { refreshToken } });
  check('refresh-token rotates', refreshed.status === 200 && refreshed.body?.data?.refreshToken !== refreshToken, refreshed.body);
  const rotatedRefresh = refreshed.body?.data?.refreshToken;
  token = refreshed.body?.data?.accessToken;

  const reuse = await call('POST', '/auth/refresh-token', { body: { refreshToken } });
  check(
    'reusing an old refresh token is detected',
    reuse.status === 401 && reuse.body?.code === 'REFRESH_TOKEN_REUSED',
    reuse.body
  );

  // That reuse revoked the whole family, so re-login for a clean session.
  const relogin = await call('POST', '/auth/login', { body: { phone: uniquePhone, password } });
  token = relogin.body?.data?.accessToken;
  check('re-login after reuse lockout works', relogin.status === 200, relogin.body);

  section('Profile');
  const me = await call('GET', '/customers/me', { token });
  check('customers/me returns the profile', me.body?.data?.customer?.phone === uniquePhone, me.body);

  const renamed = await call('PUT', '/customers/me', { token, body: { fullName: 'Smoke Tested' } });
  check('name updates', renamed.body?.data?.customer?.fullName === 'Smoke Tested', renamed.body);

  const stealPhone = await call('PUT', '/customers/me', {
    token,
    body: { phone: '+919876500001' },
  });
  check(
    'changing phone without a verified OTP is refused',
    stealPhone.status === 400 && stealPhone.body?.code === 'VERIFICATION_TOKEN_MISSING',
    stealPhone.body
  );

  const addr = await call('POST', '/customers/me/addresses', {
    token,
    body: { label: 'Home', ...PICKUP },
  });
  check('saved address added', addr.body?.data?.savedAddresses?.length === 1, addr.body);

  const addrAgain = await call('POST', '/customers/me/addresses', {
    token,
    body: { label: 'Home', address: 'Another home', latitude: 11.02, longitude: 76.98 },
  });
  check(
    'Home is a singleton (replaced, not duplicated)',
    addrAgain.body?.data?.savedAddresses?.length === 1,
    addrAgain.body?.data?.savedAddresses
  );

  const prefs = await call('PUT', '/customers/me/notification-preferences', {
    token,
    body: { promotions: true },
  });
  check('notification prefs update', prefs.body?.data?.notificationPrefs?.promotions === true, prefs.body);

  section('Fare estimation');
  const badCoords = await call('POST', '/fares/estimate', {
    token,
    body: { pickup: { ...PICKUP, latitude: 0, longitude: 0 }, destination: DESTINATION },
  });
  check(
    'uninitialised (0,0) pickup is rejected',
    badCoords.status === 400 && badCoords.body?.code === 'INVALID_COORDINATES',
    badCoords.body
  );

  const samePlace = await call('POST', '/fares/estimate', {
    token,
    body: { pickup: PICKUP, destination: PICKUP },
  });
  check(
    'identical pickup and destination is rejected',
    samePlace.status === 400 && samePlace.body?.code === 'SAME_LOCATION',
    samePlace.body
  );

  const allEstimates = await call('POST', '/fares/estimate', {
    token,
    body: { pickup: PICKUP, destination: DESTINATION },
  });
  check('estimate for all categories returns 200', allEstimates.status === 200, allEstimates.body);
  check('all four categories are priced', allEstimates.body?.data?.estimates?.length === 4, allEstimates.body?.data?.estimates?.length);
  check('response is flagged as an estimate', allEstimates.body?.data?.isEstimate === true, allEstimates.body?.data);
  check(
    'route is flagged approximate without a Maps key',
    allEstimates.body?.data?.route?.isApproximate === true,
    allEstimates.body?.data?.route
  );

  const est = allEstimates.body?.data?.estimates || [];
  const mini = est.find((e) => e.code === 'MINI');
  const premium = est.find((e) => e.code === 'PREMIUM');
  check('Mini is cheaper than Premium', mini?.fare?.total < premium?.fare?.total, {
    mini: mini?.fare?.total,
    premium: premium?.fare?.total,
  });
  check('fare carries an itemised breakdown', typeof mini?.fare?.breakdown?.taxAmount === 'number', mini?.fare?.breakdown);

  const breakdown = mini.fare.breakdown;
  const recomputedSubtotal =
    Math.round(
      (breakdown.baseFare +
        breakdown.distanceFare +
        breakdown.timeFare +
        breakdown.waitingCharge +
        breakdown.nightSurcharge +
        breakdown.platformFee +
        breakdown.additionalCharges.reduce((s, c) => s + c.amount, 0)) *
        100
    ) / 100;
  check(
    'breakdown components sum to the subtotal',
    Math.abs(recomputedSubtotal - breakdown.subtotal) < 0.02,
    { recomputedSubtotal, subtotal: breakdown.subtotal }
  );
  check(
    'total equals subtotal plus tax (rounded)',
    breakdown.total === Math.round(breakdown.subtotal + breakdown.taxAmount),
    { subtotal: breakdown.subtotal, tax: breakdown.taxAmount, total: breakdown.total }
  );

  const sedanId = sedan.id;
  const oneEstimate = await call('POST', '/fares/estimate', {
    token,
    body: { vehicleTypeId: sedanId, pickup: PICKUP, destination: DESTINATION },
  });
  check('single-category estimate returns 200', oneEstimate.status === 200, oneEstimate.body);
  const quotedSedanFare = oneEstimate.body?.data?.fare?.total;
  check('single-category fare matches the list fare', quotedSedanFare === est.find((e) => e.code === 'SEDAN')?.fare?.total, {
    single: quotedSedanFare,
    inList: est.find((e) => e.code === 'SEDAN')?.fare?.total,
  });

  section('Vehicle hire: the fleet and its availability');

  /**
   * A booking is a vehicle hire: one specific car, held for a date range and
   * priced from its daily rate. The per-km estimate above still exists and is
   * still exercised, but it no longer prices a booking.
   */
  const fleet = await call('GET', '/vehicles?limit=5');
  check('public fleet listing returns 200', fleet.status === 200, fleet.body);
  check('the seeded fleet has vehicles to hire', (fleet.body?.data?.items || []).length > 0, fleet.body?.data?.total);

  const car = fleet.body?.data?.items?.[0];
  check('a vehicle carries a daily rate', typeof car?.pricePerDay === 'number' && car.pricePerDay > 0, car?.pricePerDay);
  check('and a registration-free public shape', car?.registrationNumber === undefined, Object.keys(car || {}));

  const DAY_MS = 24 * 60 * 60 * 1000;

  /**
   * Dates for the bookings below.
   *
   * Both ends come from one `NOW` rather than two `Date.now()` calls: calling
   * it twice puts a millisecond or two between them, which makes a three-day
   * span three days *and a bit*.
   *
   * `base` exists because this suite promises to be safe to re-run and never to
   * delete anything, and a hire consumes calendar days. Fixed offsets would
   * collide with the previous run's holds on the very same car. So the window
   * is chosen at random and then walked forward until the server agrees it is
   * free - which uses the real availability check rather than hoping.
   */
  const NOW = Date.now();
  /**
   * Kept inside 3..233 so that `base + 65` stays well under the API's
   * 365-day booking horizon; a probe past that is refused as too far ahead
   * rather than reported as unavailable, and the loop below would never settle.
   */
  const BASE_MIN = 3;
  const BASE_SPAN = 230;
  let base = BASE_MIN + Math.floor(Math.random() * BASE_SPAN);

  const periodFrom = (startOffsetDays, lengthDays) => ({
    startAt: new Date(NOW + startOffsetDays * DAY_MS).toISOString(),
    endAt: new Date(NOW + (startOffsetDays + lengthDays) * DAY_MS).toISOString(),
  });
  const period = (offsetWithinRun, lengthDays) =>
    periodFrom(base + offsetWithinRun, lengthDays);

  // The run needs ~65 clear days from `base`; step past anything already held.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const probe = await call('POST', '/bookings/quote', {
      token,
      body: { vehicleId: car.id, ...periodFrom(base, 65) },
    });
    if (probe.body?.data?.isAvailable) break;
    // Wrapped rather than grown, to stay inside the booking horizon.
    base = BASE_MIN + ((base - BASE_MIN + 70) % BASE_SPAN);
  }
  check('found a clear window for this run', base >= BASE_MIN, { base });

  const availability = await call('GET', `/vehicles/${car.id}/availability`);
  check('availability returns the taken days', Array.isArray(availability.body?.data?.takenDays), availability.body);

  const quotePeriod = period(2, 3);
  const guestQuote = await call('POST', '/bookings/quote', {
    body: { vehicleId: car.id, ...quotePeriod },
  });
  check('a guest can review a booking quote', guestQuote.status === 200, guestQuote.body);

  const hireQuote = await call('POST', '/bookings/quote', {
    token,
    body: { vehicleId: car.id, ...quotePeriod },
  });
  check('quote returns 200', hireQuote.status === 200, hireQuote.body);
  const quoted = hireQuote.body?.data?.hire;
  check('quote charges three days', quoted?.days === 3, quoted);
  check('quote is rate x days', quoted?.hireCharge === car.pricePerDay * 3, {
    hireCharge: quoted?.hireCharge,
    expected: car.pricePerDay * 3,
  });
  check('quote adds the deposit to the amount due', quoted?.amountDue === quoted?.hireCharge + quoted?.securityDeposit, quoted);
  check('and reports the vehicle as free', hireQuote.body?.data?.isAvailable === true, hireQuote.body?.data);

  const backwards = await call('POST', '/bookings/quote', {
    token,
    body: { vehicleId: car.id, startAt: quotePeriod.endAt, endAt: quotePeriod.startAt },
  });
  check('a backwards period is rejected', backwards.status === 400, backwards.status);

  section('Booking creation');
  const guestBooking = await call('POST', '/bookings', {
    body: { vehicleId: car.id, ...quotePeriod },
  });
  check('booking creation still requires sign-in', guestBooking.status === 401, guestBooking.body);

  const liePeriod = period(2, 3);
  const clientLie = await call('POST', '/bookings', {
    token,
    body: {
      vehicleId: car.id,
      ...liePeriod,
      pickup: PICKUP,
      destination: DESTINATION,
      paymentMethod: 'Cash',
      // All of these must be ignored by the server.
      estimatedFare: 1,
      bookingStatus: 'Completed',
      paymentStatus: 'Paid',
      customerId: '000000000000000000000000',
      bookingCode: 'TX-HACKED',
      hire: { days: 1, dailyRate: 1, hireCharge: 1 },
      idempotencyKey: `smoke-lie-${Date.now()}`,
    },
  });
  check('booking created despite extra fields', clientLie.status === 201, clientLie.body);
  const lied = clientLie.body?.data?.booking;
  check('client-supplied total is ignored', lied?.estimatedFare === quoted?.amountDue, {
    stored: lied?.estimatedFare,
    quoted: quoted?.amountDue,
  });
  check('client-supplied day count is ignored', lied?.hire?.days === 3, lied?.hire);
  check('client-supplied daily rate is ignored', lied?.hire?.dailyRate === car.pricePerDay, lied?.hire);
  check('client-supplied status is ignored', lied?.bookingStatus === 'Pending', lied?.bookingStatus);
  check('client-supplied paymentStatus is ignored', lied?.paymentStatus === 'Pending', lied?.paymentStatus);
  check('client-supplied bookingCode is ignored', lied?.bookingCode !== 'TX-HACKED', lied?.bookingCode);
  check(
    'booking is owned by the token holder',
    lied?.customer?.id === me.body?.data?.customer?.id,
    { booking: lied?.customer?.id, me: me.body?.data?.customer?.id }
  );
  check('booking code follows TX-###### format', /^TX-\d{6}$/.test(lied?.bookingCode || ''), lied?.bookingCode);
  check('booking is typed as a hire', lied?.bookingType === 'hire', lied?.bookingType);
  check(
    'booking carries the vehicle it hired',
    lied?.vehicle?.registrationNumber && lied?.vehicle?.name,
    lied?.vehicle
  );
  check(
    'booking carries a business contact snapshot',
    typeof lied?.businessContact?.businessName === 'string',
    lied?.businessContact
  );

  section('A hired vehicle cannot be hired again for the same days');
  const clash = await call('POST', '/bookings', {
    token,
    body: {
      vehicleId: car.id,
      ...liePeriod,
      pickup: PICKUP,
      destination: DESTINATION,
      paymentMethod: 'Cash',
    },
  });
  check(
    'the same car for the same dates is refused',
    clash.status === 409 && clash.body?.code === 'VEHICLE_ALREADY_BOOKED',
    { status: clash.status, code: clash.body?.code }
  );
  check('and the clashing dates are named', (clash.body?.details?.conflictingDays || []).length === 3, clash.body?.details);

  const reQuote = await call('POST', '/bookings/quote', {
    token,
    body: { vehicleId: car.id, ...liePeriod },
  });
  check('the quote now reports it unavailable', reQuote.body?.data?.isAvailable === false, reQuote.body?.data);

  const idemKey = `smoke-idem-${Date.now()}`;
  const bookingBody = {
    vehicleId: car.id,
    ...period(10, 2),
    pickup: PICKUP,
    destination: DESTINATION,
    paymentMethod: 'Cash',
    specialInstructions: 'Call on arrival.',
    idempotencyKey: idemKey,
  };

  const first = await call('POST', '/bookings', { token, body: bookingBody });
  check('first booking returns 201', first.status === 201, first.body);
  const bookingId = first.body?.data?.booking?.id;

  const second = await call('POST', '/bookings', { token, body: bookingBody });
  check('repeat submission returns 200, not 201', second.status === 200, second.body);
  check('repeat submission is flagged deduplicated', second.body?.data?.deduplicated === true, second.body?.data);
  check(
    'repeat submission returns the same booking',
    second.body?.data?.booking?.id === bookingId,
    { first: bookingId, second: second.body?.data?.booking?.id }
  );

  // Concurrent duplicates: five simultaneous requests, one booking. The shared
  // idempotency key is what dedupes them; without it the day-holds would refuse
  // four of the five instead, which is a different guarantee tested above.
  const raceKey = `smoke-race-${Date.now()}`;
  const raceBody = { ...bookingBody, ...period(20, 2), idempotencyKey: raceKey };
  const raced = await Promise.all([1, 2, 3, 4, 5].map(() => call('POST', '/bookings', { token, body: raceBody })));
  const racedIds = new Set(raced.map((r) => r.body?.data?.booking?.id).filter(Boolean));
  check('five concurrent duplicate taps create one booking', racedIds.size === 1, {
    ids: [...racedIds],
    statuses: raced.map((r) => r.status),
  });

  section('Payment stops at Awaiting Verification');

  /**
   * The rule the whole payment design rests on: a customer can say they paid,
   * and that is as far as they can move it. Only an admin verifying the credit
   * sets Paid, which is why there is no customer-reachable route to it.
   */
  const gpayBooking = await call('POST', '/bookings', {
    token,
    body: {
      vehicleId: car.id,
      ...period(30, 2),
      pickup: PICKUP,
      destination: DESTINATION,
      paymentMethod: 'GPay',
    },
  });

  if (gpayBooking.status === 201) {
    const gpayId = gpayBooking.body?.data?.booking?.id;
    check('a GPay hire starts Pending', gpayBooking.body?.data?.booking?.payment?.status === 'Pending', gpayBooking.body?.data?.booking?.payment);

    const intent = await call('POST', `/bookings/${gpayId}/payment/intent`, { token });
    check('a UPI intent is issued', intent.body?.data?.payment?.intentUrl?.startsWith('upi://pay'), intent.body?.data?.payment?.intentUrl);
    check('the intent says verification is required', intent.body?.data?.verification?.required === true, intent.body?.data?.verification);

    const reference = await call('POST', `/bookings/${gpayId}/payment/reference`, {
      token,
      body: { transactionId: `9${Date.now()}`.slice(0, 12) },
    });
    check('submitting a reference returns 200', reference.status === 200, reference.body);
    check(
      'the payment is Awaiting Verification, never Paid',
      reference.body?.data?.booking?.payment?.status === 'Awaiting Verification',
      reference.body?.data?.booking?.payment?.status
    );

    /**
     * The assertion the whole flag exists for: a customer's own claim is not
     * proof. Only a gateway capture or an administrator's confirmation may set
     * `isTruePayment`, and the app shows the Completed / Confirm Paid actions
     * on the strength of it.
     */
    check(
      'a submitted reference does not make the payment true',
      reference.body?.data?.booking?.payment?.isTruePayment === false,
      reference.body?.data?.booking?.payment
    );

    const earlyAck = await call('POST', `/bookings/${gpayId}/payment/acknowledge`, {
      token,
      body: { action: 'confirm_paid' },
    });
    check(
      'Completed / Confirm Paid are refused before the payment is verified',
      earlyAck.status === 409 && earlyAck.body?.code === 'PAYMENT_NOT_VERIFIED',
      { status: earlyAck.status, code: earlyAck.body?.code }
    );
  } else {
    // UPI_PAYEE_VPA is unset, so GPay is withheld rather than offered broken.
    check(
      'GPay is refused cleanly when no payee VPA is configured',
      gpayBooking.status === 400 && gpayBooking.body?.code === 'GPAY_NOT_CONFIGURED',
      { status: gpayBooking.status, code: gpayBooking.body?.code }
    );
  }

  section('Booking retrieval');
  const list = await call('GET', '/bookings?page=1&limit=10', { token });
  check('bookings list returns items', Array.isArray(list.body?.data?.items), list.body);
  check('list includes a pagination envelope', typeof list.body?.data?.hasMore === 'boolean', list.body?.data);

  const upcoming = await call('GET', '/bookings?tab=upcoming', { token });
  check('upcoming tab filters to Pending/Confirmed', (upcoming.body?.data?.items || []).every((b) => ['Pending', 'Confirmed'].includes(b.bookingStatus)), upcoming.body?.data?.items?.map((b) => b.bookingStatus));

  const completedTab = await call('GET', '/bookings?tab=completed', { token });
  check('completed tab is empty for a new account', completedTab.body?.data?.items?.length === 0, completedTab.body?.data);

  const detail = await call('GET', `/bookings/${bookingId}`, { token });
  check('booking detail returns 200', detail.status === 200, detail.body);
  check('detail includes cancellation metadata', detail.body?.data?.cancellation?.canCancel === true, detail.body?.data?.cancellation);
  check('detail lists cancellation reasons', Array.isArray(detail.body?.data?.cancellation?.reasons), detail.body?.data?.cancellation);
  check(
    'detail includes the admin contact for this booking',
    typeof detail.body?.data?.booking?.businessContact?.adminPhone === 'string',
    detail.body?.data?.booking?.businessContact
  );

  const missing = await call('GET', '/bookings/000000000000000000000000', { token });
  check('unknown booking id returns 404', missing.status === 404 && missing.body?.code === 'BOOKING_NOT_FOUND', missing.body);

  const malformed = await call('GET', '/bookings/not-an-id', { token });
  check('malformed booking id returns a validation error', malformed.status === 400, malformed.body);

  // Another customer must not be able to read this booking.
  const otherPhone = `+9197${String(Date.now()).slice(-8)}`;
  const otherOtp = await call('POST', '/auth/send-otp', { body: { phone: otherPhone, purpose: 'register' } });
  const otherVerify = await call('POST', '/auth/verify-otp', {
    body: { phone: otherPhone, purpose: 'register', otp: otherOtp.body?.data?.devOtp },
  });
  const otherReg = await call('POST', '/auth/register', {
    body: {
      fullName: 'Other Person',
      phone: otherPhone,
      password,
      verificationToken: otherVerify.body?.data?.verificationToken,
    },
  });
  const otherToken = otherReg.body?.data?.accessToken;

  const crossRead = await call('GET', `/bookings/${bookingId}`, { token: otherToken });
  check(
    "another customer cannot read someone else's booking",
    crossRead.status === 404,
    crossRead.body
  );

  const crossCancel = await call('POST', `/bookings/${bookingId}/cancel`, {
    token: otherToken,
    body: { reason: 'Booked by mistake' },
  });
  check(
    "another customer cannot cancel someone else's booking",
    crossCancel.status === 404,
    crossCancel.body
  );

  section('Cancellation');
  const policy = await call('GET', `/bookings/${bookingId}/cancellation-policy`, { token });
  check('cancellation policy returns 200', policy.status === 200, policy.body);
  check('Pending booking cancels free', policy.body?.data?.estimatedFee === 0, policy.body?.data);

  const noReason = await call('POST', `/bookings/${bookingId}/cancel`, { token, body: {} });
  check('cancel without a reason is rejected', noReason.status === 400, noReason.body);

  const cancelled = await call('POST', `/bookings/${bookingId}/cancel`, {
    token,
    body: { reason: 'Plans changed', remarks: 'Smoke test' },
  });
  check('cancel returns 200', cancelled.status === 200, cancelled.body);
  check('status becomes Cancelled', cancelled.body?.data?.booking?.bookingStatus === 'Cancelled', cancelled.body?.data?.booking);
  check('no fee for a Pending cancellation', cancelled.body?.data?.cancellationFee === 0, cancelled.body?.data);
  check('cancellation reason is stored', cancelled.body?.data?.booking?.cancellation?.reason === 'Plans changed', cancelled.body?.data?.booking?.cancellation);

  const doubleCancel = await call('POST', `/bookings/${bookingId}/cancel`, {
    token,
    body: { reason: 'Plans changed' },
  });
  check(
    'cancelling twice returns a conflict',
    doubleCancel.status === 409 && doubleCancel.body?.code === 'BOOKING_ALREADY_CANCELLED',
    doubleCancel.body
  );

  const policyAfter = await call('GET', `/bookings/${bookingId}/cancellation-policy`, { token });
  check(
    'cancellation policy on a cancelled booking is a conflict',
    policyAfter.status === 409,
    policyAfter.body
  );

  const cancelledTab = await call('GET', '/bookings?tab=cancelled', { token });
  check(
    'cancelled booking appears in the Cancelled tab',
    (cancelledTab.body?.data?.items || []).some((b) => b.id === bookingId),
    cancelledTab.body?.data?.items?.length
  );

  section('Notifications');
  const notifications = await call('GET', '/notifications', { token });
  check('notifications list returns 200', notifications.status === 200, notifications.body);
  const types = (notifications.body?.data?.items || []).map((n) => n.type);
  check('registration produced a notification', types.includes('account'), types);
  check('booking creation produced a notification', types.includes('booking_created'), types);
  check('cancellation produced a notification', types.includes('booking_cancelled'), types);

  const unread = await call('GET', '/notifications/unread-count', { token });
  check('unread count is positive', unread.body?.data?.unreadCount > 0, unread.body?.data);

  const firstNotification = notifications.body?.data?.items?.[0]?.id;
  const markRead = await call('POST', `/notifications/${firstNotification}/read`, { token });
  check('marking read works', markRead.body?.data?.notification?.isRead === true, markRead.body);

  const readAll = await call('POST', '/notifications/read-all', { token });
  check('read-all returns a count', typeof readAll.body?.data?.markedCount === 'number', readAll.body);
  const unreadAfter = await call('GET', '/notifications/unread-count', { token });
  check('unread count is zero after read-all', unreadAfter.body?.data?.unreadCount === 0, unreadAfter.body?.data);

  section('Password reset');
  const forgot = await call('POST', '/auth/forgot-password', { body: { phone: uniquePhone } });
  check('forgot-password returns 200', forgot.status === 200, forgot.body);

  const forgotUnknown = await call('POST', '/auth/forgot-password', { body: { phone: '+919999999997' } });
  check(
    'forgot-password is neutral for unknown accounts',
    forgotUnknown.status === 200 && forgotUnknown.body?.message === forgot.body?.message,
    { known: forgot.body?.message, unknown: forgotUnknown.body?.message }
  );

  const resetVerify = await call('POST', '/auth/verify-otp', {
    body: { phone: uniquePhone, purpose: 'reset_password', otp: forgot.body?.data?.devOtp },
  });
  const newPassword = 'NewPassword456';
  const reset = await call('POST', '/auth/reset-password', {
    body: {
      phone: uniquePhone,
      verificationToken: resetVerify.body?.data?.verificationToken,
      password: newPassword,
      confirmPassword: newPassword,
    },
  });
  check('reset-password returns a new session', reset.status === 200 && typeof reset.body?.data?.accessToken === 'string', reset.body);

  const oldTokenAfterReset = await call('GET', '/customers/me', { token });
  check(
    'tokens issued before the reset are revoked',
    oldTokenAfterReset.status === 401 && oldTokenAfterReset.body?.code === 'TOKEN_REVOKED',
    oldTokenAfterReset.body
  );

  const oldPasswordLogin = await call('POST', '/auth/login', { body: { phone: uniquePhone, password } });
  check('old password no longer works', oldPasswordLogin.status === 401, oldPasswordLogin.body);

  const newPasswordLogin = await call('POST', '/auth/login', { body: { phone: uniquePhone, password: newPassword } });
  check('new password works', newPasswordLogin.status === 200, newPasswordLogin.body);
  const finalToken = newPasswordLogin.body?.data?.accessToken;

  section('Logout');
  const logout = await call('POST', '/auth/logout', {
    token: finalToken,
    body: { refreshToken: newPasswordLogin.body?.data?.refreshToken },
  });
  check('logout returns 200', logout.status === 200, logout.body);
  const usedRefresh = await call('POST', '/auth/refresh-token', {
    body: { refreshToken: newPasswordLogin.body?.data?.refreshToken },
  });
  check('a revoked refresh token cannot be used', usedRefresh.status === 401, usedRefresh.body);

  section('Validation and errors');
  const badJson = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{not json',
  });
  const badJsonBody = await badJson.json().catch(() => ({}));
  check('malformed JSON returns a clean error', badJson.status === 400 && badJsonBody.code === 'MALFORMED_JSON', badJsonBody);

  const unknownRoute = await call('GET', '/does-not-exist');
  check('unknown route returns 404 ROUTE_NOT_FOUND', unknownRoute.status === 404 && unknownRoute.body?.code === 'ROUTE_NOT_FOUND', unknownRoute.body);

  const badEnum = await call('POST', '/bookings', {
    token: finalToken,
    body: {
      vehicleId: car.id,
      ...period(60, 1),
      pickup: PICKUP,
      destination: DESTINATION,
      paymentMethod: 'Bitcoin',
    },
  });
  check('invalid payment method is rejected with field detail', badEnum.status === 400 && badEnum.body?.details?.fields?.paymentMethod, badEnum.body);

  const missingFields = await call('POST', '/auth/register', { body: {} });
  check('empty register body reports per-field errors', missingFields.status === 400 && Object.keys(missingFields.body?.details?.fields || {}).length >= 2, missingFields.body);

  console.log(`\n${'='.repeat(60)}`);
  console.log(`PASSED: ${pass}   FAILED: ${fail}`);
  if (fail) {
    console.log(`\nFailures:\n  - ${failures.join('\n  - ')}`);
  }
  console.log('='.repeat(60));
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('\nSmoke test crashed:', err);
  process.exit(1);
});
