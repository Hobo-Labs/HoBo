CREATE INDEX CONCURRENTLY events_lane_position
    ON :"store_schema".events (lane, global_position)
    WHERE lane IS NOT NULL;
