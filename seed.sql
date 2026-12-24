INSERT INTO users (username, email)
SELECT 
    'User ' || i,
    'user' || i || '@example.com'
FROM generate_series(1, 1000) AS i
ON CONFLICT DO NOTHING;
INSERT INTO items(item, quantity) values('cup', 50000), ('jug', 5),('mug', 5),('plate', 5),('box', 5);
