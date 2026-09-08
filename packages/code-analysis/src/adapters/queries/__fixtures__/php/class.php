<?php

class Calculator
{
    public function add(int $a, int $b): int
    {
        return $a + $b;
    }

    public function sum(array $values): int
    {
        $total = 0;
        foreach ($values as $value) {
            $total = $this->add($total, $value);
        }
        return $total;
    }
}
