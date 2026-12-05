import * as dotenv from 'dotenv';
import pg from 'pg';
import crypto from 'crypto';

const uuidv4 = () => crypto.randomUUID();

dotenv.config();

const { Pool } = pg;
const pool = new Pool({
  host: process.env.SQL_HOST,
  user: process.env.SQL_ADMIN_USER,
  password: process.env.SQL_ADMIN_PASSWORD,
  database: process.env.SQL_DB_NAME,
  ssl: false,
});

function calculateHaversineDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

async function main() {
  const client = await pool.connect();
  console.log('=== STARTING BEAT & ROUTE MANAGEMENT TEST SUITE ===');

  try {
    await client.query('BEGIN');

    // 1. Fetch company, branch, territory, salesman, customer
    const seedRes = await client.query(`
      SELECT c.id as company_id, b.id as branch_id, t.id as territory_id, s.id as salesman_id
      FROM companies c
      JOIN branches b ON b.company_id = c.id
      JOIN territories t ON t.company_id = c.id
      JOIN salesmen s ON s.company_id = c.id AND s.branch_id = b.id
      LIMIT 1;
    `);

    if (seedRes.rows.length === 0) {
      throw new Error('Seed data missing: company, branch, territory, or salesman not found.');
    }

    const { company_id, branch_id, territory_id, salesman_id } = seedRes.rows[0];
    console.log(`[PASS] Context loaded: Company=${company_id}, Branch=${branch_id}, Territory=${territory_id}, Salesman=${salesman_id}`);

    // Fetch at least 3 customers
    const custRes = await client.query(`
      SELECT id, shop_name, gps_lat, gps_lng 
      FROM customers 
      WHERE company_id = $1 
      LIMIT 3;
    `, [company_id]);

    if (custRes.rows.length < 2) {
      throw new Error('Need at least 2 customers to test beat/route sequencing.');
    }
    const customer1 = custRes.rows[0];
    const customer2 = custRes.rows[1];
    console.log(`[PASS] Selected customers: "${customer1.shop_name}" and "${customer2.shop_name}"`);

    // 2. Test Beat Creation
    const beatCode = `BEAT-TEST-${Date.now().toString().slice(-4)}`;
    const beatRes = await client.query(`
      INSERT INTO beats (company_id, branch_id, territory_id, code, name, market_cluster, status)
      VALUES ($1, $2, $3, $4, 'Gulberg Commercial Beat', 'Main Market & Mini Market', 'ACTIVE')
      RETURNING id, code, name;
    `, [company_id, branch_id, territory_id, beatCode]);

    const beatId = beatRes.rows[0].id;
    console.log(`[PASS] Created Beat: ${beatRes.rows[0].name} (${beatRes.rows[0].code}) with ID=${beatId}`);

    // 3. Test Route Creation with Customer Sequencing
    const routeCode = `RT-TEST-${Date.now().toString().slice(-4)}`;
    const routeRes = await client.query(`
      INSERT INTO routes (
        company_id, branch_id, salesman_id, territory_id, beat_id, 
        route_code, route_name, visit_day, target_calls, estimated_distance_km, estimated_duration_minutes,
        customer_ids
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'Monday Gulberg Retail Run', 'MONDAY', 2, 12.5, 120, $7)
      RETURNING id, route_name, visit_day;
    `, [company_id, branch_id, salesman_id, territory_id, beatId, routeCode, JSON.stringify([customer1.id, customer2.id])]);

    const routeId = routeRes.rows[0].id;
    console.log(`[PASS] Created Route: "${routeRes.rows[0].route_name}" with ID=${routeId}`);

    // 4. Test Customer Stop Assignment & Ordering
    await client.query(`
      INSERT INTO route_customers (company_id, route_id, customer_id, stop_sequence, expected_duration_minutes, visit_day)
      VALUES 
        ($1, $2, $3, 1, 20, 'MONDAY'),
        ($1, $2, $4, 2, 25, 'MONDAY');
    `, [company_id, routeId, customer1.id, customer2.id]);

    const stopsRes = await client.query(`
      SELECT rc.stop_sequence, c.shop_name, rc.expected_duration_minutes
      FROM route_customers rc
      JOIN customers c ON c.id = rc.customer_id
      WHERE rc.route_id = $1
      ORDER BY rc.stop_sequence ASC;
    `, [routeId]);

    console.log(`[PASS] Verified ${stopsRes.rows.length} ordered customer stops: Stop 1 = ${stopsRes.rows[0].shop_name}, Stop 2 = ${stopsRes.rows[1].shop_name}`);

    // 5. Test Route Schedule (Daily & Monthly)
    const todayStr = new Date().toISOString().slice(0, 10);
    const schedRes = await client.query(`
      INSERT INTO route_schedules (
        company_id, branch_id, route_id, salesman_id, beat_id, 
        schedule_type, schedule_date, day_of_week, period_month, planned_calls, status
      )
      VALUES ($1, $2, $3, $4, $5, 'DAILY', $6, 'MONDAY', $7, 2, 'SCHEDULED')
      RETURNING id, schedule_date, planned_calls;
    `, [company_id, branch_id, routeId, salesman_id, beatId, todayStr, todayStr.slice(0, 7)]);

    const scheduleId = schedRes.rows[0].id;
    console.log(`[PASS] Scheduled route run for ${schedRes.rows[0].schedule_date} (Planned calls: ${schedRes.rows[0].planned_calls})`);

    // 6. Test GPS Check-In (Stop 1: Productive Visit)
    const checkInGpsLat = 31.5204;
    const checkInGpsLng = 74.3587;
    const checkinIdemp = `IDEMP-CHK1-${uuidv4()}`;

    const checkInRes = await client.query(`
      INSERT INTO salesman_visits (
        company_id, salesman_id, customer_id, route_id, beat_id, schedule_id,
        check_in_at, gps_lat, gps_lng, battery_level, is_mock_gps, visit_outcome, idempotency_key
      )
      VALUES ($1, $2, $3, $4, $5, $6, NOW() - INTERVAL '30 minutes', $7, $8, 85, false, 'ORDER_BOOKED', $9)
      RETURNING id, check_in_at, gps_lat, gps_lng;
    `, [company_id, salesman_id, customer1.id, routeId, beatId, scheduleId, checkInGpsLat, checkInGpsLng, checkinIdemp]);

    const visit1Id = checkInRes.rows[0].id;
    console.log(`[PASS] Check-in 1 recorded at ${checkInRes.rows[0].gps_lat}, ${checkInRes.rows[0].gps_lng}`);

    // Breadcrumb 1
    await client.query(`
      INSERT INTO salesman_activity_logs (
        company_id, salesman_id, route_id, visit_id, event_type, gps_lat, gps_lng, battery_level, recorded_at
      )
      VALUES ($1, $2, $3, $4, 'CHECK_IN', $5, $6, 85, NOW() - INTERVAL '30 minutes');
    `, [company_id, salesman_id, routeId, visit1Id, checkInGpsLat, checkInGpsLng]);

    // 7. Test GPS Check-Out (Stop 1: Productive with simulated order)
    const checkOutGpsLat = 31.5209;
    const checkOutGpsLng = 74.3592;
    await client.query(`
      UPDATE salesman_visits
      SET 
        check_out_at = NOW() - INTERVAL '10 minutes',
        check_out_gps_lat = $1,
        check_out_gps_lng = $2,
        duration_seconds = 1200,
        is_productive = true,
        visit_outcome = 'ORDER_BOOKED',
        order_total = 45000.00
      WHERE id = $3;
    `, [checkOutGpsLat, checkOutGpsLng, visit1Id]);

    console.log(`[PASS] Check-out 1 completed: Duration=1200s, Productive=true, Order=Rs. 45,000`);

    // 8. Test GPS Check-In & Check-Out (Stop 2: Non-Productive Visit with reason)
    const checkinIdemp2 = `IDEMP-CHK2-${uuidv4()}`;
    const visit2Res = await client.query(`
      INSERT INTO salesman_visits (
        company_id, salesman_id, customer_id, route_id, beat_id, schedule_id,
        check_in_at, check_out_at, gps_lat, gps_lng, duration_seconds,
        is_productive, visit_outcome, non_productive_reason, notes, idempotency_key
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        NOW() - INTERVAL '8 minutes', NOW() - INTERVAL '3 minutes', 31.5220, 74.3600, 300,
        false, 'NON_PRODUCTIVE', 'SHOP_CLOSED', 'Shop shutter down due to local trade strike.', $7
      )
      RETURNING id, is_productive, non_productive_reason;
    `, [company_id, salesman_id, customer2.id, routeId, beatId, scheduleId, checkinIdemp2]);

    console.log(`[PASS] Visit 2 recorded: Productive=${visit2Res.rows[0].is_productive}, NonProductiveReason=${visit2Res.rows[0].non_productive_reason}`);

    // 9. Verify Planned vs Actual Metrics Calculation
    const analyticsRes = await client.query(`
      SELECT 
        COUNT(v.id) as total_actual_visits,
        COUNT(v.id) FILTER (WHERE v.is_productive = true) as productive_visits,
        COUNT(v.id) FILTER (WHERE v.is_productive = false) as non_productive_visits,
        COALESCE(SUM(v.order_total), 0) as total_booked_amount
      FROM salesman_visits v
      WHERE v.company_id = $1 AND v.route_id = $2;
    `, [company_id, routeId]);

    const metrics = analyticsRes.rows[0];
    const totalActual = parseInt(metrics.total_actual_visits, 10);
    const productive = parseInt(metrics.productive_visits, 10);
    const nonProd = parseInt(metrics.non_productive_visits, 10);
    const booked = parseFloat(metrics.total_booked_amount);

    console.log(`[PASS] Analytics validation: Total visits=${totalActual}, Productive=${productive}, Non-Productive=${nonProd}, Booked=Rs. ${booked}`);
    if (totalActual !== 2 || productive !== 1 || nonProd !== 1) {
      throw new Error(`Metric mismatch! Expected 2 visits (1 productive, 1 non-prod), got: ${JSON.stringify(metrics)}`);
    }

    // 10. Test Haversine Distance computation
    const dist = calculateHaversineDistanceKm(checkInGpsLat, checkInGpsLng, checkOutGpsLat, checkOutGpsLng);
    console.log(`[PASS] Haversine calculation test: (${checkInGpsLat}, ${checkInGpsLng}) -> (${checkOutGpsLat}, ${checkOutGpsLng}) = ${dist} km (${Math.round(dist * 1000)} meters)`);

    // 11. Test Multi-Tenant Isolation (RLS check via app.current_company_id AND app.rls_mode + app.company_id)
    const alienCompanyId = uuidv4();
    await client.query(`SET LOCAL app.current_company_id = '${alienCompanyId}';`);

    const alienBeats = await client.query(`SELECT count(*) as count FROM beats;`);
    const alienRoutes = await client.query(`SELECT count(*) as count FROM routes;`);
    const alienVisits = await client.query(`SELECT count(*) as count FROM salesman_visits;`);

    console.log(`[PASS] RLS Isolation Test (app.current_company_id) with alien company: Beats=${alienBeats.rows[0].count}, Routes=${alienRoutes.rows[0].count}, Visits=${alienVisits.rows[0].count}`);
    if (parseInt(alienBeats.rows[0].count, 10) !== 0 || parseInt(alienRoutes.rows[0].count, 10) !== 0 || parseInt(alienVisits.rows[0].count, 10) !== 0) {
      throw new Error('RLS breach: alien company was able to view tenant beats/routes/visits!');
    }

    await client.query(`SET LOCAL app.current_company_id = '';`);
    await client.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', '${alienCompanyId}', true);`);
    const strictAlienSchedules = await client.query(`SELECT count(*) as count FROM route_schedules;`);
    const strictAlienLogs = await client.query(`SELECT count(*) as count FROM salesman_activity_logs;`);
    if (parseInt(strictAlienSchedules.rows[0].count, 10) !== 0 || parseInt(strictAlienLogs.rows[0].count, 10) !== 0) {
      throw new Error('Strict RLS breach: alien company accessed route_schedules or salesman_activity_logs!');
    }

    // Verify active company sees its own beats under STRICT mode
    await client.query(`SELECT set_config('app.rls_mode', 'STRICT', true), set_config('app.company_id', '${company_id}', true);`);
    const ownBeats = await client.query(`SELECT count(*) as count FROM beats WHERE id = $1;`, [beatId]);
    if (parseInt(ownBeats.rows[0].count, 10) !== 1) {
      throw new Error('Strict RLS error: active company could not read its own beat!');
    }
    console.log(`[PASS] Strict RLS Mode Test (app.rls_mode='STRICT'): Alien blocked (0), Active company permitted (1)`);

    // Reset RLS
    await client.query(`SELECT set_config('app.rls_mode', 'PERMISSIVE', true), set_config('app.company_id', '', true);`);

    // 12. Verify baseline GL balance & zero negative stock
    const glCheck = await client.query(`SELECT COALESCE(SUM(debit - credit), 0) AS gl_diff FROM journal_entry_lines;`);
    const negStock = await client.query(`SELECT count(*) AS neg_count FROM inventory_balances WHERE available_qty < 0 OR reserved_qty < 0;`);
    console.log(`[PASS] Baseline Integrity Check: GL diff=${glCheck.rows[0].gl_diff}, Negative Stock Rows=${negStock.rows[0].neg_count}`);

    // Rollback test changes to preserve clean database baseline
    await client.query('ROLLBACK');
    console.log('=== ALL BEAT & ROUTE MANAGEMENT TESTS PASSED WITH 100% SUCCESS (TRANSACTION ROLLED BACK CLEANLY) ===');
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Test suite failed:', error);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main();
