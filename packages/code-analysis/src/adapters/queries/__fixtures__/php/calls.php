<?php

function double(int $x): int
{
    return $x * 2;
}

function quadruple(int $x): int
{
    return double(double($x));
}
