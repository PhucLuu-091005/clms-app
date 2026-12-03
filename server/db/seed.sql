-- Demo accounts: parent.a@clms.test and parent.b@clms.test, password Clms-demo-2026 (bcrypt, cost 10).
-- Fixed ids and ON CONFLICT DO NOTHING make a re-run a no-op.
-- The export files are synthetic until CM-14 records real ones.

INSERT INTO parents (id, email, password_hash) VALUES
  ('00000000-0000-4000-8000-0000000000a1', 'parent.a@clms.test', '$2b$10$TGa8nVEdleaFu21Y6rGtru9JDNtGUglYmfWjT3JtU609VX02uStce'),
  ('00000000-0000-4000-8000-0000000000b1', 'parent.b@clms.test', '$2b$10$TGa8nVEdleaFu21Y6rGtru9JDNtGUglYmfWjT3JtU609VX02uStce')
ON CONFLICT DO NOTHING;

INSERT INTO children (id, parent_id, name) VALUES
  ('00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a1', 'Child A'),
  ('00000000-0000-4000-8000-0000000000b2', '00000000-0000-4000-8000-0000000000b1', 'Child B')
ON CONFLICT DO NOTHING;

INSERT INTO devices (id, child_id, external_id, export_file) VALUES
  ('00000000-0000-4000-8000-0000000000a3', '00000000-0000-4000-8000-0000000000a2', 'phone-child-a', 'data/exports/child-a-synthetic.csv'),
  ('00000000-0000-4000-8000-0000000000b3', '00000000-0000-4000-8000-0000000000b2', 'phone-child-b', 'data/exports/child-b-synthetic.csv')
-- A replaced device clears export_file; relinking the demo device and re-seeding restores the mapping.
ON CONFLICT (id) DO UPDATE SET export_file = EXCLUDED.export_file WHERE devices.external_id = EXCLUDED.external_id;
